import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import {
  HEALTH_RULE_LABELS,
  type HealthFinding,
  type HealthRuleResult,
  type HealthTrigger,
} from "@/lib/brain-health";
import type { BrainSource, SuggestionState } from "@/lib/domain";
import { SUGGESTION_ACTIONS, type NewSuggestionInput } from "@/lib/schemas/suggestion";
import { SYSTEM_ACTOR } from "@/server/auth/actor";
import { evaluateHealth } from "@/server/brain/health/rules";
import type { HealthSnapshot } from "@/server/brain/health/snapshot";
import type { DbOrTx, Tx } from "@/server/db/client";
import {
  brainHealthInputs,
  brainHealthRuns,
  decisions,
  planImports,
  projects,
  questions,
  repoCommits,
  repoPullRequests,
  repoSyncs,
  suggestions,
  taskLinks,
  tasks,
  type AdrInput,
  type BrainFileInput,
  type BranchInput,
} from "@/server/db/schema";

import { withTransaction, type ServiceContext } from "./context";
import { notFound } from "./errors";
import { findProject, type Project } from "./projects";
import { createSuggestions, suggestionFingerprint } from "./suggestions";

/**
 * Brain health (T3.2, PRD RF-42, RF-43, 5.15): pure rules (`src/server/brain/health/rules.ts`)
 * over a snapshot read from the database only. GitHub is never called here: what the database
 * doesn't keep is collected beforehand into `brain_health_inputs` (`src/server/github/brain-health.ts`,
 * or `brain-sync` for an upload brain). Runs after every plan import, daily, and on "Rodar agora";
 * every project with a brain or an app repo, AI on or off; archived projects are skipped.
 *
 * Findings become suggestions (origin `brain_health`, actor `system`) through `createSuggestions`,
 * whose fingerprint makes a rerun add nothing and keeps a dismissed one from coming back. A finding
 * that goes away leaves its pending suggestion alone (João may still want to read it); it just
 * isn't proposed again.
 */

export type BrainHealthRun = typeof brainHealthRuns.$inferSelect;

/** Suggestions per rule and run, so a brain with many gaps doesn't bury the list. */
export const MAX_SUGGESTIONS_PER_RULE = 20;
/** The short cache of GitHub reads for the health inputs (as the repo sync's). */
export const HEALTH_COLLECT_INTERVAL_MS = 5 * 60_000;
/** Where ADRs live in the brain pattern (PRD 5.8). */
export const ADR_DIR = "arquitetura/adr";

/** A project the rules apply to: not archived, with a brain or an app repo. */
export function isHealthApplicable(
  p: Pick<Project, "archivedAt" | "brainSource" | "appRepo">,
): boolean {
  return p.archivedAt === null && (p.brainSource !== null || p.appRepo !== null);
}

/** The brain files every brain should have (PRD 5.15), at the brain's root. */
export function expectedBrainFiles(p: Pick<Project, "planPath" | "decisionsPath">): string[] {
  return [
    ...new Set(
      ["AGENTS.md", "README.md", p.decisionsPath ?? "decisoes.md", p.planPath].filter(
        (x): x is string => !!x,
      ),
    ),
  ];
}

export async function listHealthProjects(svc: ServiceContext): Promise<Project[]> {
  return svc.db
    .select()
    .from(projects)
    .where(
      and(
        isNull(projects.archivedAt),
        or(isNotNull(projects.brainSource), isNotNull(projects.appRepo)),
      ),
    )
    .orderBy(asc(projects.createdAt));
}

// ---- snapshot ----

/** Everything the rules read, from the database only. */
/** `merged_pr_without_task` looks at PRs merged this recently. */
const MERGED_PR_WINDOW = "7 days";

export async function buildHealthSnapshot(db: DbOrTx, project: Project): Promise<HealthSnapshot> {
  const [lastImport] = await db
    .select({ warnings: planImports.warnings })
    .from(planImports)
    .where(eq(planImports.projectId, project.id))
    .orderBy(desc(planImports.createdAt))
    .limit(1);

  const cards = await db
    .select({
      task: tasks,
      // Qualified by hand: Drizzle leaves a single table's columns unqualified, and inside the
      // subquery `id` would be the link's.
      hasPr: sql<boolean>`exists (select 1 from ${taskLinks} l where l.task_id = ${tasks}.id and l.kind = 'pr')`,
    })
    .from(tasks)
    .where(and(eq(tasks.projectId, project.id), isNull(tasks.archivedAt)))
    .orderBy(asc(tasks.number));

  // A file that no import read is unknown, not empty.
  const [read] = await db
    .select({
      questions: sql<boolean>`bool_or(${planImports.questionCount} is not null)`,
      decisions: sql<boolean>`bool_or(${planImports.decisionCount} is not null)`,
    })
    .from(planImports)
    .where(eq(planImports.projectId, project.id));
  const questionRows = read?.questions
    ? await db
        .select({ ref: questions.ref, state: questions.state })
        .from(questions)
        .where(eq(questions.projectId, project.id))
    : null;
  const decisionRows = read?.decisions
    ? await db
        .select({ date: decisions.decidedOn })
        .from(decisions)
        .where(eq(decisions.projectId, project.id))
    : null;

  let commits: Date[] | null = null;
  let mergedPulls: HealthSnapshot["mergedPulls"] = null;
  if (project.appRepo) {
    const repo = project.appRepo.toLowerCase();
    const [sync] = await db
      .select({ syncedAt: repoSyncs.syncedAt })
      .from(repoSyncs)
      .where(eq(repoSyncs.repo, repo));
    const commitRows = await db
      .select({ at: repoCommits.committedAt })
      .from(repoCommits)
      .where(eq(repoCommits.repo, repo));
    const pullRows = await db
      .select({
        number: repoPullRequests.number,
        title: repoPullRequests.title,
        url: repoPullRequests.url,
        cites: sql<boolean>`exists (select 1 from ${taskLinks} l where l.kind = 'pr' and lower(l.repo) = ${repo} and l.ref = ${repoPullRequests}.number::text)`,
      })
      .from(repoPullRequests)
      .where(
        and(
          eq(repoPullRequests.repo, repo),
          eq(repoPullRequests.state, "merged"),
          // The rule's window (RF-43): merged in the last 7 days. The table keeps closed PRs a bit
          // longer (10 days, for the weekly digest), so the window is set here, not by retention.
          sql`coalesce(${repoPullRequests.closedAt}, ${repoPullRequests.updatedAt}) >= now() - ${MERGED_PR_WINDOW}::interval`,
        ),
      )
      .orderBy(desc(repoPullRequests.number));
    // Known once synced, or once a webhook brought something.
    if (sync?.syncedAt || commitRows.length > 0 || pullRows.length > 0) {
      commits = commitRows.map((c) => c.at);
      mergedPulls = pullRows.map((p) => ({
        number: p.number,
        title: p.title,
        url: p.url,
        citesCard: p.cites,
      }));
    }
  }

  const [inputs] = await db
    .select()
    .from(brainHealthInputs)
    .where(eq(brainHealthInputs.projectId, project.id));
  // Files read for this brain only: a GitHub brain's from its current repo, an upload's from
  // `brain-sync`. A relinked brain's old files don't count.
  const filesKnown =
    inputs?.files != null &&
    project.brainSource !== null &&
    inputs.filesSource === project.brainSource &&
    (project.brainSource !== "github" ||
      inputs.filesRepo === (project.brainRepo?.toLowerCase() ?? null));
  const branchesKnown =
    inputs?.branches != null &&
    project.appRepo !== null &&
    inputs.branchesRepo === project.appRepo.toLowerCase();
  // Every file expected now; one the check didn't cover (a path changed since) is unknown.
  const checked = new Map((filesKnown ? inputs.files! : []).map((f) => [f.path, f.exists]));
  const files = expectedBrainFiles(project).map((path) => ({
    path,
    exists: checked.get(path) ?? null,
  }));

  return {
    project: {
      id: project.id,
      key: project.key,
      brainSource: project.brainSource,
      brainRepo: project.brainRepo,
      appRepo: project.appRepo,
      planPath: project.planPath,
    },
    plan: lastImport ? { warnings: lastImport.warnings } : null,
    tasks: cards.map(({ task, hasPr }) => ({
      id: task.id,
      ref: `${project.key}-${task.number}`,
      href: `/projects/${project.key}/tasks/${task.number}`,
      title: task.title,
      status: task.status,
      planRef: task.planRef,
      planCriteria: task.planCriteria,
      planPendencies: task.planPendencies,
      planDone: task.planDone,
      planRemoved: task.planRemovedAt !== null,
      createdAt: task.createdAt,
      completedAt: task.completedAt,
      hasPullRequest: hasPr,
    })),
    questions: questionRows,
    decisions: decisionRows
      ? {
          dates: decisionRows.map((d) => d.date).filter((d): d is string => d !== null),
          path: project.decisionsPath,
        }
      : null,
    commits,
    mergedPulls,
    brainFiles: filesKnown
      ? { files, adrs: inputs.adrs ?? null, adrDir: inputs.adrDir ?? ADR_DIR }
      : null,
    branches: branchesKnown
      ? {
          defaultBranch: inputs.defaultBranch,
          items: inputs.branches!.map((b) => ({
            name: b.name,
            committedAt: new Date(b.committedAt),
          })),
          complete: inputs.branchesComplete,
        }
      : null,
  };
}

// ---- run ----

/** A proposal as `createSuggestions` takes it, with the fingerprint it will have. */
type Proposal = { input: NewSuggestionInput; fingerprint: string; kind: "note" | "move_task" };

function proposalOf(projectId: string, rule: HealthRuleResult["rule"], f: HealthFinding): Proposal {
  const rationale = `Saúde do brain: ${HEALTH_RULE_LABELS[rule].title}. ${f.message}`.slice(
    0,
    2_000,
  );
  const p = f.proposal!;
  if (p.kind === "move_task") {
    const action = SUGGESTION_ACTIONS.move_task.parse({ status: p.status });
    return {
      kind: "move_task",
      fingerprint: suggestionFingerprint("move_task", { taskId: p.taskId }, action),
      input: {
        kind: "move_task",
        origin: "brain_health",
        project: projectId,
        task: p.taskId,
        rationale,
        action,
      },
    };
  }
  const action = SUGGESTION_ACTIONS.note.parse({ text: p.text.slice(0, 5_000) });
  return {
    kind: "note",
    fingerprint: suggestionFingerprint("note", { projectId }, action),
    input: { kind: "note", origin: "brain_health", project: projectId, rationale, action },
  };
}

/**
 * The suggestions a run proposes: one per finding that has a proposal, minus the ones already
 * known, then at most `MAX_SUGGESTIONS_PER_RULE` per rule. Known: any brain_health note with that
 * fingerprint, whatever its state (accepting a note applies nothing, so "Ciente" means don't say
 * it again), and a pending or dismissed move (an accepted one may come back, a card reopened).
 */
export function healthSuggestions(
  projectId: string,
  results: HealthRuleResult[],
  known: Map<string, SuggestionState> = new Map(),
): NewSuggestionInput[] {
  const out: NewSuggestionInput[] = [];
  for (const result of results) {
    const fresh = result.findings
      .filter((f) => f.proposal)
      .map((f) => proposalOf(projectId, result.rule, f))
      .filter((p) => {
        const state = known.get(p.fingerprint);
        if (!state) return true;
        return p.kind === "move_task" && state !== "pending" && state !== "dismissed";
      });
    out.push(...fresh.slice(0, MAX_SUGGESTIONS_PER_RULE).map((p) => p.input));
  }
  return out;
}

/** The fingerprints of the brain_health suggestions a run could propose, with their states. */
async function knownFingerprints(
  tx: Tx,
  projectId: string,
  results: HealthRuleResult[],
): Promise<Map<string, SuggestionState>> {
  const all = results.flatMap((r) =>
    r.findings.filter((f) => f.proposal).map((f) => proposalOf(projectId, r.rule, f).fingerprint),
  );
  if (all.length === 0) return new Map();
  const rows = await tx
    .select({ fingerprint: suggestions.fingerprint, state: suggestions.state })
    .from(suggestions)
    .where(and(eq(suggestions.origin, "brain_health"), inArray(suggestions.fingerprint, all)));
  const known = new Map<string, SuggestionState>();
  // Pending or dismissed win over accepted: those are the ones that block.
  for (const r of rows) {
    if (!known.has(r.fingerprint) || r.state === "pending" || r.state === "dismissed") {
      known.set(r.fingerprint, r.state);
    }
  }
  return known;
}

const countOf = (results: HealthRuleResult[], status: "warning" | "error") =>
  results.filter((r) => r.status === status).length;

/**
 * Runs the rules for one project, inside the given transaction, as the `system` actor: snapshot,
 * rules, suggestions, then the run row (last, so a concurrent run never waits on it while holding
 * a card). Returns null for a project the rules don't apply to.
 */
async function runInTx(
  tx: Tx,
  projectId: string,
  trigger: HealthTrigger,
  now: Date,
): Promise<BrainHealthRun | null> {
  // KEY SHARE on the project row: a relink (`updateProjectLink` locks it FOR UPDATE) waits for this
  // run, or this run waits for it and reads the new link, so stale findings are never written
  // after the relink cleared them. Card moves (FOR SHARE) and numbering (an UPDATE that touches no
  // key) don't conflict with it.
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("key share");
  if (!project) throw notFound("project", projectId);
  if (!isHealthApplicable(project)) return null;

  const results = evaluateHealth(await buildHealthSnapshot(tx, project), now);
  const proposals = healthSuggestions(
    project.id,
    results,
    await knownFingerprints(tx, project.id, results),
  );
  const system: ServiceContext = { db: tx, actor: SYSTEM_ACTOR };
  const { created } = proposals.length
    ? await createSuggestions(system, proposals)
    : { created: [] };

  const row = {
    trigger,
    results,
    errors: countOf(results, "error"),
    warnings: countOf(results, "warning"),
    suggestionsCreated: created.length,
    ranAt: now,
  };
  const [run] = await tx
    .insert(brainHealthRuns)
    .values({ projectId: project.id, ...row })
    .onConflictDoUpdate({ target: brainHealthRuns.projectId, set: row })
    .returning();
  return run;
}

/**
 * Runs the health rules for a project in their own transaction (daily job, "Rodar agora"). Takes
 * the project's plan-import lock first, the one `importPlan` takes before any card, so a run and
 * an import never wait on each other's locks.
 */
export async function runBrainHealth(
  svc: ServiceContext,
  projectRef: string,
  options: { trigger: HealthTrigger; now?: Date },
): Promise<BrainHealthRun | null> {
  const found = await findProject(svc.db, projectRef);
  if (!found) throw notFound("project", projectRef);
  return withTransaction({ db: svc.db, actor: SYSTEM_ACTOR }, async ({ tx }) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`plan_import:${found.id}`}))`);
    return runInTx(tx, found.id, options.trigger, options.now ?? new Date());
  });
}

/**
 * The run after a plan import, inside the import's transaction, as a savepoint: a failure rolls
 * back only the run (logged), never the import.
 */
export async function runBrainHealthAfterImport(tx: Tx, projectId: string): Promise<void> {
  try {
    await withTransaction({ db: tx, actor: SYSTEM_ACTOR }, ({ tx: inner }) =>
      runInTx(inner, projectId, "import", new Date()),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        where: "brain-health/after-import",
        projectId,
        message: String(error),
        cause: error instanceof Error && error.cause ? String(error.cause) : undefined,
        stack: error instanceof Error ? error.stack : undefined,
      }),
    );
  }
}

// ---- inputs ----

export type HealthInputs = {
  /** The brain's files; absent leaves the stored ones. */
  brain?: {
    source: BrainSource;
    /** The GitHub repo read; null for an upload. */
    repo: string | null;
    files: BrainFileInput[];
    adrs: AdrInput[] | null;
    adrDir: string;
  };
  /** The app repo's branches; absent leaves the stored ones. */
  branches?: {
    repo: string;
    defaultBranch: string | null;
    items: BranchInput[];
    complete: boolean;
  };
};

/** Saves what was collected for the rules (from GitHub, or `brain-sync`). */
export async function storeHealthInputs(
  svc: ServiceContext,
  projectId: string,
  inputs: HealthInputs,
  now: Date = new Date(),
): Promise<void> {
  const set: Partial<typeof brainHealthInputs.$inferInsert> = { updatedAt: now };
  if (inputs.brain) {
    Object.assign(set, {
      files: inputs.brain.files,
      adrs: inputs.brain.adrs,
      adrDir: inputs.brain.adrDir,
      filesSource: inputs.brain.source,
      filesRepo: inputs.brain.repo?.toLowerCase() ?? null,
      filesCheckedAt: now,
    });
  }
  if (inputs.branches) {
    Object.assign(set, {
      branchesRepo: inputs.branches.repo.toLowerCase(),
      defaultBranch: inputs.branches.defaultBranch,
      branches: inputs.branches.items,
      branchesComplete: inputs.branches.complete,
      branchesCheckedAt: now,
    });
  }
  await withTransaction(svc, async ({ tx }) => {
    await tx
      .insert(brainHealthInputs)
      .values({ projectId, ...set })
      .onConflictDoUpdate({ target: brainHealthInputs.projectId, set });
  });
}

export type HealthCollectClaim = { claimed: true } | { claimed: false; retryAt: Date };

/**
 * The short cache of the GitHub reads: one read per project per `HEALTH_COLLECT_INTERVAL_MS`, so
 * "Rodar agora" clicked twice asks GitHub once (the rules still run).
 */
export async function claimHealthCollect(
  svc: ServiceContext,
  projectId: string,
  now: Date = new Date(),
): Promise<HealthCollectClaim> {
  return withTransaction(svc, async ({ tx }) => {
    await tx.insert(brainHealthInputs).values({ projectId }).onConflictDoNothing();
    const [row] = await tx
      .select({ attemptedAt: brainHealthInputs.attemptedAt })
      .from(brainHealthInputs)
      .where(eq(brainHealthInputs.projectId, projectId))
      .for("update");
    if (row.attemptedAt) {
      const retryAt = new Date(row.attemptedAt.getTime() + HEALTH_COLLECT_INTERVAL_MS);
      if (retryAt > now) return { claimed: false, retryAt };
    }
    await tx
      .update(brainHealthInputs)
      .set({ attemptedAt: now })
      .where(eq(brainHealthInputs.projectId, projectId));
    return { claimed: true };
  });
}

// ---- read (the panel) ----

export type BrainHealth = {
  applicable: boolean;
  run: BrainHealthRun | null;
  filesCheckedAt: Date | null;
  branchesCheckedAt: Date | null;
};

/** The panel's data, from the database only. */
export async function getBrainHealth(
  svc: ServiceContext,
  projectRef: string,
): Promise<BrainHealth> {
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);
  const [run] = await svc.db
    .select()
    .from(brainHealthRuns)
    .where(eq(brainHealthRuns.projectId, project.id));
  const [inputs] = await svc.db
    .select({
      filesCheckedAt: brainHealthInputs.filesCheckedAt,
      branchesCheckedAt: brainHealthInputs.branchesCheckedAt,
    })
    .from(brainHealthInputs)
    .where(eq(brainHealthInputs.projectId, project.id));
  return {
    applicable: isHealthApplicable(project),
    run: run ?? null,
    filesCheckedAt: inputs?.filesCheckedAt ?? null,
    branchesCheckedAt: inputs?.branchesCheckedAt ?? null,
  };
}
