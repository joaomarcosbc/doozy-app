import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { gapAnalysisBlock } from "@/lib/ai-actions";
import type { NewSuggestionInput } from "@/lib/schemas/suggestion";
import { escapeContextText } from "@/server/ai/escape";
import {
  brainDocPaths,
  keyFilePaths,
  withRootEntries,
  renderGapSources,
  type GapSources,
  type SourceFile,
} from "@/server/ai/gap-sources";
import { priceOf } from "@/server/ai/pricing";
import { cutAtLine } from "@/server/ai/text";
import { brainHealthInputs, brainHealthRuns, repoCommits, suggestions } from "@/server/db/schema";
import type { GitHubAppClient } from "@/server/github/client";

import { requireWrite } from "./access";
import { runAi, type AiRuntime } from "./ai";
import {
  AI_ACTIONS_EFFORT,
  AI_ACTIONS_SYSTEM,
  criteriaList,
  requireAiProject,
  text,
  type AiActionResult,
} from "./ai-actions";
import { aiBoundaries, brainShared, planShared, type AiBoundaries } from "./ai-context";
import { monthSpend, type AiRun } from "./ai-usage";
import { ADR_DIR } from "./brain-health";
import { withTransaction, type ServiceContext } from "./context";
import { conflict, notFound } from "./errors";
import { listInstalledRepos } from "./github";
import { ciOf } from "./github-links";
import { findProject, type Project } from "./projects";
import {
  createSuggestions,
  normalizeSuggestionText,
  obsoleteSuggestions,
  pendingSuggestions,
  suggestionItems,
  type Suggestion,
  type SuggestionItem,
} from "./suggestions";

/**
 * "O que está faltando" (T3.4, PRD RF-45, idea D3): on demand, for one project with AI on, the
 * model compares what the brain asks (PRD, plan, ADRs, questions, health) with what the app repo
 * shows (file tree, key files, CI, deploys) and names concrete gaps, each one a `create_task`
 * suggestion (origin `gap_analysis`) with a card in the plan's format. Nothing changes until João
 * accepts one.
 *
 * GitHub is read first, outside any transaction, through `GapReader` (stubbed in tests), and only
 * from the project's own app and brain repos; a repo that a project with AI off (or archived) also
 * uses isn't read at all. The request: the shared system prompt and `<context>` (T3.5's cache
 * breakpoint), then `<sources>` (second breakpoint), then the earlier suggestions and the task.
 *
 * Repeats: a gap is known by its card's title (normalized as fingerprints are). One João dismissed
 * or accepted is never saved again; one still pending is returned as it is. The model sees the
 * pending and dismissed titles and may say which pending ones the code has since resolved: those
 * are closed as obsolete (`dismissed` by `system`, fingerprint freed), as in T3.5.
 */

export type GapReader = Pick<GitHubAppClient, "headCommit" | "readTree" | "readFile">;

export const GAP_CATEGORIES = [
  "tests",
  "ci",
  "deploy",
  "security",
  "lgpd",
  "adr",
  "other",
] as const;
export type GapCategory = (typeof GAP_CATEGORIES)[number];

export const GAP_CATEGORY_LABELS: Record<GapCategory, string> = {
  tests: "Testes",
  ci: "CI",
  deploy: "Deploy",
  security: "Segurança",
  lgpd: "LGPD",
  adr: "Decisão sem ADR",
  other: "Outro",
};

export const MAX_GAPS = 10;
/** The project's `<context>` is cut at a line under this. */
export const GAP_CONTEXT_MAX_CHARS = 80_000;
/** The earlier suggestions block, cut at a line under this. */
const EARLIER_MAX_CHARS = 12_000;
/** Earlier pending gaps the model may mark as resolved. */
const EARLIER_PENDING_LIMIT = 40;
/** Dismissed gap titles shown to the model. */
const EARLIER_DISMISSED_LIMIT = 40;
/** Decided gaps (dismissed, accepted) whose titles aren't saved again. */
const DECIDED_LIMIT = 300;
/** Default-branch commits whose CI goes. */
const CI_COMMITS = 5;
/**
 * The whole request's text (system, context, sources, question) stays under this many characters
 * (about 60k tokens); `tests/integration/gap-analysis.test.ts` checks it.
 */
export const MAX_GAP_INPUT_CHARS = 225_000;
/** The answer: up to ten cards with prompt and criteria, after medium-effort thinking. */
const MAX_OUTPUT_TOKENS = 20_000;

export const GAP_TASK = [
  "Tarefa: apontar o que está faltando no projeto (RF-45): lacunas concretas entre o que o PRD, o plano, os ADRs, as perguntas e a saúde do brain pedem e o que o repo do app, o CI e o deploy mostram.",
  "Categorias (category): tests (teste ausente para uma regra ou fluxo importante), ci (CI ausente ou incompleto), deploy (deploy, ambientes, variáveis, migrações), security (autenticação, segredos, permissões, dependências), lgpd (dados pessoais, retenção, consentimento, dados de cliente), adr (decisão tomada sem ADR, ADR proposto parado), other.",
  "Só lacunas que o contexto e as fontes mostram. Na justificativa, cite a evidência (arquivo, cartão CHAVE-N, ADR, pergunta P<n>, regra da saúde) e por que importa. Nada genérico, nada que um cartão do plano já cubra, nada que repita uma sugestão de <earlier>.",
  "Cada lacuna vira um cartão no formato do plano: título curto, um prompt para um agente de código (o que fazer, onde e com que restrições, em até 1.200 caracteres) e de 1 a 10 critérios de aceite verificáveis.",
  `No máximo ${MAX_GAPS} lacunas, da mais importante para a menos. Se nada concreto faltar, devolva a lista vazia.`,
  "Em resolved_earlier, liste os ids (G1, G2…) das sugestões pendentes de <earlier> que as fontes mostram já resolvidas ou que deixaram de valer; deixe vazio se não souber.",
].join("\n");

/**
 * The structured output. One fixed schema for every run (a schema that changed with the earlier
 * list would change the request's prefix and miss the cache): `resolved_earlier` takes ids shaped
 * `G<n>`, and one that names no earlier pending suggestion is ignored.
 */
export const gapOutput = z
  .object({
    gaps: z
      .array(
        z
          .object({
            category: z.enum(GAP_CATEGORIES),
            title: text(200).describe("A lacuna, em poucas palavras"),
            justification: text(1_800).describe(
              "Por que falta e onde está a evidência, em português do Brasil",
            ),
            card: z
              .object({
                title: text(200).describe("Título curto do cartão proposto"),
                prompt: text(4_000).describe("O prompt para um agente de código, em Markdown"),
                criteria: criteriaList,
              })
              .strict(),
          })
          .strict(),
      )
      .max(MAX_GAPS),
    resolved_earlier: z
      .array(z.string().regex(/^G\d{1,2}$/))
      .max(EARLIER_PENDING_LIMIT)
      .describe("Ids (G1, G2…) das sugestões pendentes de <earlier> já resolvidas"),
  })
  .strict();

export type GapAnalysisResult = AiActionResult & {
  /** Earlier pending gaps the model said are resolved, closed as obsolete. */
  obsoleted: number;
};

// ---- sources ----

/** Health rules about the brain's content: a brain shared with a closed project drops them. */
const BRAIN_RULES = [
  "missing_files",
  "adr_proposed_stale",
  "decisions_stale",
  "open_question_pendency",
  "plan_missing_criteria",
  "plan_unknown_dependency",
  "plan_divergence",
];
/** …and when its plan file is that project's too, the rules that name plan cards. */
const PLAN_RULES = ["done_without_pr"];

/** What the sources relied on, to check again right before the call (`suggestGaps`). */
export type GapSourcesBasis = {
  /** Repos read, lowercase. */
  repos: string[];
  brainShared: boolean;
  planShared: boolean;
};

const log = (part: string, project: Project, error: unknown) =>
  console.error(
    JSON.stringify({
      level: "error",
      where: "services/gap-analysis",
      part,
      project: project.key,
      message: String(error),
    }),
  );

/**
 * Reads what the analysis sends besides the project's context: from GitHub (outside any
 * transaction) the app repo's tree and key files and a GitHub brain's PRD and ADRs; from the
 * database the latest health run, the default branch's CI and, for an upload brain, the ADR
 * headers `brain-sync` sent. A repo that a project with AI off or archived also uses is never read,
 * and health results about it are left out. A failed read becomes a note, not a failure.
 */
export async function collectGapSources(
  svc: ServiceContext,
  project: Project,
  reader: GapReader | null,
): Promise<GapSources & { basis: GapSourcesBasis }> {
  const notes: string[] = [];
  const bounds = await aiBoundaries(svc.db);
  const closed = bounds.repos;
  const sharedBrain = brainShared(bounds, project);
  const sharedPlan = sharedBrain && planShared(bounds, project);
  const readRepos: string[] = [];
  const installed: Awaited<ReturnType<typeof listInstalledRepos>> = reader
    ? await listInstalledRepos(svc)
    : new Map();
  const usable = (repo: string | null, what: string) => {
    if (!repo) return null;
    if (closed.has(repo.toLowerCase())) {
      notes.push(
        `${what} também é usado por um projeto sem IA ou arquivado: ficou fora da análise.`,
      );
      return null;
    }
    return repo;
  };
  /** The repo at its default branch's tip: SHA, tree and the files `pick` chooses. */
  const read = async (repo: string, what: string) => {
    if (!reader) {
      notes.push(`GitHub App não configurada: ${what} não foi lido.`);
      return null;
    }
    const found = installed.get(repo.toLowerCase());
    if (!found) {
      notes.push(`${what} não está numa instalação ativa da GitHub App: não foi lido.`);
      return null;
    }
    readRepos.push(repo.toLowerCase());
    const sha = await reader.headCommit(
      found.installationId,
      found.fullName,
      found.defaultBranch ?? "HEAD",
    );
    let tree = await reader.readTree(found.installationId, found.fullName, sha);
    if (tree.truncated) {
      // A cut tree may miss root files: the top level alone is complete, with modes and sizes, so
      // the root key files pass the same checks (never read by name: that follows symlinks).
      const root = await reader.readTree(found.installationId, found.fullName, sha, {
        recursive: false,
      });
      tree = { ...tree, entries: withRootEntries(tree.entries, root.entries) };
    }
    const files = async (paths: string[]): Promise<SourceFile[]> =>
      (
        await Promise.all(
          paths.map(async (path) => {
            const text = await reader.readFile(found.installationId, found.fullName, path, sha);
            return text === null ? null : { path, text };
          }),
        )
      ).filter((f): f is SourceFile => f !== null);
    return { fullName: found.fullName, sha, tree, files };
  };

  const appRepo = usable(project.appRepo, "O repo do app");
  if (sharedBrain) {
    notes.push(
      "O brain é compartilhado com um projeto sem IA ou arquivado: PRD, ADRs, perguntas, decisões e as regras de saúde sobre o brain ficaram fora da análise.",
    );
  }
  const brainRepo =
    project.brainSource === "github" && !sharedBrain
      ? usable(project.brainRepo, "O repo do brain")
      : null;

  let app: GapSources["app"] = null;
  if (appRepo) {
    try {
      const r = await read(appRepo, "o repo do app");
      if (r) {
        app = {
          repo: r.fullName,
          sha: r.sha,
          entries: r.tree.entries,
          truncated: r.tree.truncated,
          files: await r.files(keyFilePaths(r.tree.entries)),
        };
      }
    } catch (error) {
      log("app", project, error);
      notes.push("Não foi possível ler o repo do app no GitHub agora.");
    }
  }

  let brain: GapSources["brain"] = null;
  if (brainRepo) {
    try {
      const r = await read(brainRepo, "o repo do brain");
      if (r) {
        const paths = brainDocPaths(r.tree.entries, ADR_DIR, project.planPath);
        const [prd] = paths.prd ? await r.files([paths.prd]) : [];
        if (!paths.prd) {
          notes.push(
            "Nenhum PRD (PRD*.md) na pasta do plano nem nas pastas acima dela: o PRD não foi enviado.",
          );
        }
        brain = { repo: r.fullName, prd: prd ?? null, adrs: await r.files(paths.adrs) };
      }
    } catch (error) {
      log("brain", project, error);
      notes.push("Não foi possível ler o PRD e os ADRs do brain no GitHub agora.");
    }
  } else if (project.brainSource === "upload" && !sharedBrain) {
    notes.push(
      "O brain vem por upload (doozy sync-brain): o PRD e o texto dos ADRs não estão disponíveis, só o plano, as perguntas, as decisões e os cabeçalhos dos ADRs.",
    );
  } else if (project.brainSource === null) {
    notes.push("O projeto não tem brain vinculado.");
  }

  // ADR headers the health inputs keep, when the texts weren't read: an upload brain's (from
  // `brain-sync`), or a GitHub brain's that failed to read now, if it's still this brain's.
  let adrHeaders: GapSources["adrHeaders"] = null;
  if (!brain && !sharedBrain && (project.brainSource === "upload" || brainRepo)) {
    const [inputs] = await svc.db
      .select({
        adrs: brainHealthInputs.adrs,
        source: brainHealthInputs.filesSource,
        repo: brainHealthInputs.filesRepo,
      })
      .from(brainHealthInputs)
      .where(eq(brainHealthInputs.projectId, project.id));
    const ours =
      inputs?.source === project.brainSource &&
      (project.brainSource === "upload" || inputs.repo === brainRepo?.toLowerCase());
    adrHeaders = ours ? (inputs.adrs ?? null) : null;
  }

  const [run] = await svc.db
    .select({ ranAt: brainHealthRuns.ranAt, results: brainHealthRuns.results })
    .from(brainHealthRuns)
    .where(eq(brainHealthRuns.projectId, project.id));
  // Rules about a repo left out (its files, ADRs, branches, PRs, its commits behind
  // `decisions_stale`) go only as "left out".
  const hidden = new Set([
    ...(project.appRepo && !appRepo
      ? ["merged_pr_without_task", "stale_branch", "decisions_stale"]
      : []),
    ...(project.brainSource === "github" && project.brainRepo && !brainRepo
      ? ["missing_files", "adr_proposed_stale"]
      : []),
    ...(sharedBrain ? BRAIN_RULES : []),
    ...(sharedPlan ? PLAN_RULES : []),
  ]);
  const health = run
    ? { ranAt: run.ranAt, results: run.results.filter((r) => !hidden.has(r.rule)) }
    : null;
  if (!run) notes.push("A saúde do brain ainda não rodou neste projeto.");

  const ci: GapSources["ci"] = [];
  if (appRepo) {
    const commits = await svc.db
      .select({ sha: repoCommits.sha, message: repoCommits.message })
      .from(repoCommits)
      .where(eq(repoCommits.repo, appRepo.toLowerCase()))
      .orderBy(desc(repoCommits.committedAt), desc(repoCommits.sha))
      .limit(CI_COMMITS);
    const states = await ciOf(
      svc.db,
      commits.map((c) => ({ repo: appRepo, sha: c.sha })),
    );
    for (const c of commits) {
      ci.push({ sha: c.sha, message: c.message, ci: states.get(`${appRepo}@${c.sha}`) ?? null });
    }
  }

  return {
    app,
    brain,
    adrHeaders,
    health,
    ci,
    notes,
    basis: { repos: readRepos, brainShared: sharedBrain, planShared: sharedPlan },
  };
}

/**
 * Whether what the sources were read under still holds (T3.8): GitHub reads take seconds, and
 * meanwhile a repo read may have become a closed project's, or the brain shared with one. Null
 * when it holds, else why not.
 */
export function sourcesChanged(
  basis: GapSourcesBasis,
  bounds: AiBoundaries,
  project: Project,
): string | null {
  if (basis.repos.some((r) => bounds.repos.has(r))) return "repo_closed";
  if (!basis.brainShared && brainShared(bounds, project)) return "brain_shared";
  if (!basis.planShared && planShared(bounds, project)) return "plan_shared";
  return null;
}

// ---- the action ----

const titleOf = (action: unknown) =>
  normalizeSuggestionText(String((action as { title?: unknown } | null)?.title ?? ""));
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** Gap suggestions João decided (dismissed by him, accepted, edited), newest first. */
async function decidedGaps(svc: ServiceContext, projectId: string): Promise<Suggestion[]> {
  return svc.db
    .select()
    .from(suggestions)
    .where(
      and(
        eq(suggestions.projectId, projectId),
        eq(suggestions.origin, "gap_analysis"),
        eq(suggestions.kind, "create_task"),
        inArray(suggestions.state, ["dismissed", "accepted", "edited"]),
        // Closed as obsolete by Doozy isn't João's decision.
        sql`coalesce((${suggestions.result} ->> 'obsolete')::boolean, false) = false`,
      ),
    )
    .orderBy(desc(suggestions.resolvedAt), desc(suggestions.id))
    .limit(DECIDED_LIMIT);
}

/**
 * The question after `<sources>`: the earlier suggestions (pending ones with an id the model may
 * mark resolved, dismissed titles not to repeat), then the task. Accepted ones don't go: an edited
 * one's text is João's, and the card it made is a manual card.
 */
function questionFor(project: Project, pending: SuggestionItem[], dismissed: Suggestion[]) {
  const lines: string[] = [];
  if (pending.length) {
    lines.push("Pendentes (o João ainda não decidiu):");
    pending.forEach((s, i) => {
      const title = (s.action as { title?: string }).title ?? "";
      lines.push(`G${i + 1}. ${oneLine(title)} — ${oneLine(s.rationale).slice(0, 300)}`);
    });
  }
  const gone = dismissed.filter((s) => s.state === "dismissed").slice(0, EARLIER_DISMISSED_LIMIT);
  if (gone.length) {
    lines.push("Descartadas pelo João (não proponha de novo):");
    for (const s of gone) lines.push(`- ${oneLine((s.action as { title?: string }).title ?? "")}`);
  }
  const earlier = lines.length
    ? [
        `<earlier project="${project.key}">`,
        cutAtLine(lines.map(escapeContextText).join("\n"), EARLIER_MAX_CHARS, "[… lista cortada]"),
        "</earlier>",
        "",
      ]
    : [];
  return [...earlier, GAP_TASK, "", `O que está faltando em ${project.key}?`].join("\n");
}

/**
 * "O que está faltando" (RF-45). Refused before anything is read or sent when the project is
 * archived, has AI off, or has neither brain nor app repo (`gap_no_sources`). Without a key, with
 * an unpriced model or at the cap, GitHub isn't read and `runAi` refuses as for every action.
 */
export async function suggestGaps(
  svc: ServiceContext,
  runtime: AiRuntime,
  projectRef: string,
  options: { github?: GapReader | null; now?: Date } = {},
): Promise<GapAnalysisResult> {
  requireWrite(svc);
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);
  requireAiProject(project);
  const why = gapAnalysisBlock(project);
  if (why) throw conflict(`${project.key} has no brain or app repo to analyse`, { reason: why });

  const pending = (
    await pendingSuggestions(svc, {
      projectId: project.id,
      origin: "gap_analysis",
      kinds: ["create_task"],
    })
  ).slice(-EARLIER_PENDING_LIMIT);
  const decided = await decidedGaps(svc, project.id);

  // Read GitHub only when the call can go out; otherwise `runAi` refuses (and records it).
  const callable =
    runtime.client !== null &&
    priceOf(runtime.model) !== null &&
    (await monthSpend(svc.db, options.now)) < runtime.budgetUsd;
  let sources: string | undefined;
  if (callable) {
    const collected = await collectGapSources(svc, project, options.github ?? null);
    // GitHub took a while: the project and the repos it read are checked again before the call.
    const now = await findProject(svc.db, project.id);
    if (!now) throw notFound("project", projectRef);
    requireAiProject(now);
    const changed = sourcesChanged(collected.basis, await aiBoundaries(svc.db), now);
    if (changed) {
      throw conflict(
        `What ${project.key}'s analysis read can't go to the AI any more (${changed}): nothing was sent`,
        { reason: "ai_sources_changed", cause: changed },
      );
    }
    sources = renderGapSources(collected);
  }

  const ids = pending.map((_, i) => `G${i + 1}`);
  const { output, run } = await runAi(svc, runtime, {
    purpose: "gap_analysis",
    projectIds: [project.id],
    system: AI_ACTIONS_SYSTEM,
    sources,
    prompt: questionFor(project, pending, decided),
    schema: gapOutput,
    context: { maxChars: GAP_CONTEXT_MAX_CHARS },
    effort: AI_ACTIONS_EFFORT,
    maxTokens: MAX_OUTPUT_TOKENS,
    strict: true,
    maxInputChars: MAX_GAP_INPUT_CHARS,
    now: options.now,
  });

  const known = new Set(
    decided.flatMap((s) => [
      titleOf(s.action),
      ...(s.appliedAction ? [titleOf(s.appliedAction)] : []),
    ]),
  );
  const pendingByTitle = new Map(pending.map((s) => [titleOf(s.action), s]));
  const resolved = new Set(
    (output.resolved_earlier as string[]).map((id) => pending[ids.indexOf(id)]?.id).filter(Boolean),
  );
  const kept: SuggestionItem[] = [];
  const inputs: NewSuggestionInput[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const gap of output.gaps) {
    const title = normalizeSuggestionText(gap.card.title);
    if (seen.has(title)) continue;
    seen.add(title);
    if (known.has(title)) {
      skipped++;
      continue;
    }
    const earlier = pendingByTitle.get(title);
    if (earlier) {
      // Proposed again: it still applies, whatever resolved_earlier said.
      resolved.delete(earlier.id);
      kept.push(earlier);
      continue;
    }
    inputs.push({
      kind: "create_task",
      origin: "gap_analysis",
      project: project.id,
      rationale: `${GAP_CATEGORY_LABELS[gap.category]}: ${gap.justification}`,
      action: {
        title: gap.card.title,
        descriptionMd: gap.card.prompt,
        criteria: gap.card.criteria,
      },
    });
  }
  return save(svc, inputs, run, [...resolved] as string[], kept, skipped);
}

/** One transaction: close the resolved earlier gaps, then save the new ones. */
async function save(
  svc: ServiceContext,
  inputs: NewSuggestionInput[],
  run: AiRun,
  resolved: string[],
  kept: SuggestionItem[],
  skipped: number,
): Promise<GapAnalysisResult> {
  const { obsoleted, created, repeats, stillPending } = await withTransaction(
    svc,
    async ({ tx, svc: inTx }) => {
      const obsoleted = await obsoleteSuggestions(inTx, resolved, "no_longer_applies");
      const saved = inputs.length
        ? await createSuggestions(inTx, inputs, { aiRunId: run.id })
        : { created: [], repeats: [], skipped: 0 };
      // The kept ones were read before the model call: João may have decided them meanwhile.
      const stillPending = kept.length
        ? await tx
            .select()
            .from(suggestions)
            .where(
              and(
                inArray(
                  suggestions.id,
                  kept.map((s) => s.id),
                ),
                eq(suggestions.state, "pending"),
              ),
            )
        : [];
      return { obsoleted, ...saved, stillPending };
    },
  );
  const repeatPending = repeats.filter((r) => r.state === "pending");
  const fresh = new Set([...created, ...repeatPending].map((s) => s.id));
  const items = await suggestionItems(svc, [
    ...created,
    ...repeatPending,
    ...stillPending.filter((s) => !fresh.has(s.id)),
  ]);
  return {
    suggestions: items,
    reused: false,
    created: created.length,
    skipped: skipped + repeats.length - repeatPending.length,
    run,
    obsoleted,
  };
}
