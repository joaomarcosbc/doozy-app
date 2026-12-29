import { createHash } from "node:crypto";

import { and, asc, count, desc, eq, inArray, like, max, ne, sql, type SQL } from "drizzle-orm";

import type { SuggestionKind, SuggestionOrigin } from "@/lib/domain";
import {
  listSuggestionsInput,
  newSuggestionInput,
  SUGGESTION_ACTIONS,
  TASK_KINDS,
  type ListSuggestionsInput,
  type NewSuggestionInput,
  type SuggestionAction,
} from "@/lib/schemas/suggestion";
import { SYSTEM_ACTOR } from "@/server/auth/actor";
import type { DbOrTx } from "@/server/db/client";
import { activity, projects, suggestions, tasks } from "@/server/db/schema";

import { requireUserActor } from "./access";
import { addComment } from "./comments";
import { withTransaction, type ServiceContext } from "./context";
import { conflict, notFound, validationFailed } from "./errors";
import { findProject } from "./projects";
import {
  addChecklistItem,
  createTask,
  findTask,
  formatTaskRef,
  lockTask,
  updateTask,
  type Task,
} from "./tasks";
import { parseInput } from "./validation";

/**
 * Suggestions (T3.1, RF-41, PRD 5.14): the AI and the rules (T3.2) propose, João decides. Nothing
 * here applies a suggestion on its own: `acceptSuggestion` is João's session only, and it applies
 * the action through the other services as the `system` actor, citing the suggestion in the
 * history. Usable without AI: `createSuggestions` takes plain inputs.
 */

export type Suggestion = typeof suggestions.$inferSelect;

export type SuggestionItem = Suggestion & {
  project: { id: string; key: string; name: string } | null;
  /** The card it is about, as it is now. */
  task: { id: string; ref: string; title: string; version: number; href: string } | null;
  /** The card changed since the suggestion was made: accepting asks first. */
  stale: boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- fingerprint ----

/**
 * Keys sorted, absent fields dropped; `text` maps every string. A `null` stays: it means "clear"
 * (`dueDate: null`), not "leave as is".
 */
function canonical(value: unknown, text: (s: string) => string = (s) => s): unknown {
  if (typeof value === "string") return text(value);
  if (Array.isArray(value)) return value.map((v) => canonical(v, text));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v, text)]),
    );
  }
  return value;
}

/** Text compared without case, accents' composition or extra spaces. */
export const normalizeSuggestionText = (s: string) =>
  s.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
const normalize = (value: unknown) => canonical(value, normalizeSuggestionText);

/**
 * Kind + target + normalized action (PRD 5.14), hashed. The target is the card, else the project,
 * else nothing. The rationale isn't part of it: the same proposal with other words is the same.
 */
export function suggestionFingerprint(
  kind: SuggestionKind,
  target: { taskId?: string | null; projectId?: string | null },
  action: Record<string, unknown>,
): string {
  const on = target.taskId
    ? `task:${target.taskId}`
    : target.projectId
      ? `project:${target.projectId}`
      : "none";
  return createHash("sha256")
    .update(JSON.stringify([kind, on, normalize(action)]))
    .digest("hex");
}

// ---- create ----

export type CreatedSuggestions = {
  created: Suggestion[];
  skipped: number;
  /** The rows the skipped ones repeat: pending (still to decide) or dismissed. */
  repeats: Suggestion[];
};

/**
 * Saves new suggestions, all or nothing. Each is validated (kind, action, refs: a card must exist,
 * and belong to the project when both are given). One whose fingerprint is already pending or was
 * dismissed is skipped (PRD 5.14); an accepted one may be proposed again.
 */
export async function createSuggestions(
  svc: ServiceContext,
  inputs: NewSuggestionInput[],
  options: { aiRunId?: string | null } = {},
): Promise<CreatedSuggestions> {
  const parsed = inputs.map((input) => parseInput(newSuggestionInput, input));
  return withTransaction(svc, async ({ tx, record }) => {
    const created: Suggestion[] = [];
    const repeats: Suggestion[] = [];
    let skipped = 0;
    for (const s of parsed) {
      let projectId: string | null = null;
      if (s.project) {
        const project = await findProject(tx, s.project);
        if (!project) throw notFound("project", s.project);
        projectId = project.id;
      }
      let task: Task | undefined;
      if (s.task) {
        task = await findTask(tx, s.task);
        if (!task) throw notFound("task", s.task);
        if (projectId && task.projectId !== projectId) {
          throw validationFailed([{ path: ["task"], message: "Card not in this project" }]);
        }
        projectId = task.projectId;
      }
      const action = SUGGESTION_ACTIONS[s.kind].parse(s.action) as Record<string, unknown>;
      const fingerprint = suggestionFingerprint(s.kind, { taskId: task?.id, projectId }, action);
      const [row] = await tx
        .insert(suggestions)
        .values({
          projectId,
          taskId: task?.id ?? null,
          taskVersion: task?.version ?? null,
          kind: s.kind,
          origin: s.origin,
          rationale: s.rationale,
          action,
          fingerprint,
          aiRunId: options.aiRunId ?? null,
        })
        // The partial unique index `suggestions_fingerprint_open_unique`.
        .onConflictDoNothing({
          target: suggestions.fingerprint,
          where: sql`${suggestions.state} IN ('pending', 'dismissed')`,
        })
        .returning();
      if (row) {
        created.push(row);
        continue;
      }
      skipped++;
      const [existing] = await tx
        .select()
        .from(suggestions)
        .where(
          and(
            eq(suggestions.fingerprint, fingerprint),
            inArray(suggestions.state, ["pending", "dismissed"]),
          ),
        );
      if (existing) repeats.push(existing);
    }
    // One history entry per project and origin, not one per suggestion.
    const groups = new Map<string, Suggestion[]>();
    for (const s of created) {
      const k = `${s.projectId ?? ""}|${s.origin}`;
      groups.set(k, [...(groups.get(k) ?? []), s]);
    }
    for (const group of groups.values()) {
      await record({
        action: "suggestions.created",
        entityType: "suggestion",
        projectId: group[0].projectId,
        diff: { count: group.length, origin: group[0].origin },
      });
    }
    return { created, skipped, repeats };
  });
}

// ---- read ----

export async function listSuggestions(
  svc: ServiceContext,
  input: ListSuggestionsInput = {},
): Promise<SuggestionItem[]> {
  const filter = parseInput(listSuggestionsInput, input);
  const conditions: SQL[] = [];
  if (filter.project) {
    const project = await findProject(svc.db, filter.project);
    if (!project) throw notFound("project", filter.project);
    conditions.push(eq(suggestions.projectId, project.id));
  }
  if (filter.state === "resolved") conditions.push(ne(suggestions.state, "pending"));
  else if (filter.state !== "all") conditions.push(eq(suggestions.state, filter.state));
  const rows = await svc.db
    .select()
    .from(suggestions)
    .where(and(...conditions))
    .orderBy(desc(suggestions.resolvedAt), desc(suggestions.createdAt), desc(suggestions.id))
    .limit(filter.limit);
  return withTargets(svc, rows);
}

/** How many are pending, past `listSuggestions`' limit. */
export async function countPendingSuggestions(svc: ServiceContext): Promise<number> {
  const [row] = await svc.db
    .select({ n: count() })
    .from(suggestions)
    .where(eq(suggestions.state, "pending"));
  return row.n;
}

export async function getSuggestion(svc: ServiceContext, id: string): Promise<SuggestionItem> {
  if (!UUID.test(id)) throw notFound("suggestion", id);
  const [row] = await svc.db.select().from(suggestions).where(eq(suggestions.id, id));
  if (!row) throw notFound("suggestion", id);
  const [item] = await withTargets(svc, [row]);
  return item;
}

/**
 * The pending suggestions of one origin about a card (or, without `taskId`, about the project
 * and its cards), of these kinds, oldest first. T3.5 reuses them instead of asking the model again.
 */
export async function pendingSuggestions(
  svc: ServiceContext,
  filter: {
    projectId: string;
    taskId?: string;
    origin: SuggestionOrigin;
    kinds: SuggestionKind[];
  },
): Promise<SuggestionItem[]> {
  const rows = await svc.db
    .select()
    .from(suggestions)
    .where(
      and(
        eq(suggestions.projectId, filter.projectId),
        filter.taskId ? eq(suggestions.taskId, filter.taskId) : undefined,
        eq(suggestions.origin, filter.origin),
        inArray(suggestions.kind, filter.kinds),
        eq(suggestions.state, "pending"),
      ),
    )
    .orderBy(asc(suggestions.createdAt), asc(suggestions.id));
  return withTargets(svc, rows);
}

/** Rows as the screens and the API show them, with their project and card. */
export const suggestionItems = (svc: ServiceContext, rows: Suggestion[]) => withTargets(svc, rows);

async function withTargets(svc: ServiceContext, rows: Suggestion[]): Promise<SuggestionItem[]> {
  const projectIds = [...new Set(rows.map((r) => r.projectId).filter((id) => id !== null))];
  const taskIds = [...new Set(rows.map((r) => r.taskId).filter((id) => id !== null))];
  const projectRows = projectIds.length
    ? await svc.db
        .select({ id: projects.id, key: projects.key, name: projects.name })
        .from(projects)
        .where(inArray(projects.id, projectIds))
    : [];
  const taskRows = taskIds.length
    ? await svc.db
        .select({ task: tasks, key: projects.key })
        .from(tasks)
        .leftJoin(projects, eq(projects.id, tasks.projectId))
        .where(inArray(tasks.id, taskIds))
    : [];
  const checklistAt = await checklistChangedAt(svc.db, taskIds);
  const projectOf = new Map(projectRows.map((p) => [p.id, p]));
  const taskOf = new Map(
    taskRows.map(({ task, key }) => [
      task.id,
      {
        id: task.id,
        ref: formatTaskRef(task, key),
        title: task.title,
        version: task.version,
        href: key ? `/projects/${key}/tasks/${task.number}` : `/inbox/${task.inboxNumber}`,
      },
    ]),
  );
  return rows.map((r) => {
    const task = r.taskId ? (taskOf.get(r.taskId) ?? null) : null;
    return {
      ...r,
      project: r.projectId ? (projectOf.get(r.projectId) ?? null) : null,
      task,
      stale:
        r.state === "pending" &&
        task !== null &&
        (task.version !== r.taskVersion || checklistChangedSince(r, checklistAt)),
    };
  });
}

/** Kinds whose action depends on the card's checklist (criteria, parts with criteria). */
const CHECKLIST_KINDS: ReadonlySet<SuggestionKind> = new Set(["add_criteria", "split_task"]);

/**
 * When each card's checklist last changed, from its history (`checklist.*`): checklist writes
 * don't bump the card's `version`, and a criteria suggestion made before one is stale.
 */
async function checklistChangedAt(db: DbOrTx, taskIds: string[]): Promise<Map<string, Date>> {
  if (taskIds.length === 0) return new Map();
  const rows = await db
    .select({ taskId: activity.taskId, at: max(activity.createdAt) })
    .from(activity)
    .where(and(inArray(activity.taskId, taskIds), like(activity.action, "checklist.%")))
    .groupBy(activity.taskId);
  return new Map(rows.flatMap((r) => (r.taskId && r.at ? [[r.taskId, r.at] as const] : [])));
}

const checklistChangedSince = (s: Suggestion, at: Map<string, Date>) => {
  if (!s.taskId || !CHECKLIST_KINDS.has(s.kind)) return false;
  const last = at.get(s.taskId);
  return !!last && last.getTime() > s.createdAt.getTime();
};

// ---- resolve ----

export type AcceptOptions = {
  /** João's edit of the action ("editar e aceitar"); validated by the kind's schema. */
  action?: Record<string, unknown>;
  /**
   * The card's version João saw when he confirmed, after `suggestion_stale`: the suggestion is
   * applied only if the card is still at it. A newer change asks again.
   */
  taskVersion?: number;
};

async function lockPending(tx: ServiceContext["db"], id: string) {
  if (!UUID.test(id)) throw notFound("suggestion", id);
  const [row] = await tx.select().from(suggestions).where(eq(suggestions.id, id)).for("update");
  if (!row) throw notFound("suggestion", id);
  if (row.state !== "pending") {
    throw conflict("The suggestion was already resolved", {
      reason: "suggestion_resolved",
      state: row.state,
    });
  }
  return row;
}

/**
 * Accepts a suggestion (RF-41): applies its action (or João's edit of it) through the services as
 * the `system` actor, with every change citing the suggestion, and marks it `accepted` (`edited`
 * when the action changed). One transaction: if applying fails, nothing changes. A card that
 * changed since the suggestion was made (`version`) is refused with `suggestion_stale` unless
 * João confirmed at the card's current version (`taskVersion`, PRD 5.14).
 */
export async function acceptSuggestion(
  svc: ServiceContext,
  id: string,
  options: AcceptOptions = {},
): Promise<SuggestionItem> {
  requireUserActor(svc);
  const accepted = await withTransaction(svc, async ({ tx, svc: inTx, record }) => {
    const s = await lockPending(tx, id);
    const schema = SUGGESTION_ACTIONS[s.kind];
    const action = parseInput(schema, options.action ?? s.action) as Record<string, unknown>;
    // Any difference counts, case and spacing included: what is applied is what is recorded.
    const edited =
      options.action !== undefined &&
      JSON.stringify(canonical(action)) !== JSON.stringify(canonical(schema.parse(s.action)));

    if (TASK_KINDS.has(s.kind) && !s.taskId) {
      throw conflict("The card this suggestion is about was deleted", {
        reason: "suggestion_target_gone",
      });
    }
    let task: Task | undefined;
    if (s.taskId) {
      task = await lockTask(tx, s.taskId);
      const changed =
        task.version !== s.taskVersion ||
        checklistChangedSince(s, await checklistChangedAt(tx, [task.id]));
      if (changed && options.taskVersion !== task.version) {
        throw conflict("The card changed since the suggestion was made", {
          reason: "suggestion_stale",
          task_version: task.version,
          suggestion_task_version: s.taskVersion,
        });
      }
    }

    if (task && (s.kind === "split_task" || s.kind === "add_criteria") && task.archivedAt) {
      throw conflict("The card is archived", { reason: "card_archived" });
    }
    if (task && s.kind === "split_task" && task.status === "done") {
      throw conflict("The card is done: there is nothing left to split", { reason: "card_done" });
    }

    // The change is the system's, citing the suggestion; the decision below is João's.
    const system: ServiceContext = { db: inTx.db, actor: SYSTEM_ACTOR, suggestionId: s.id };
    const made = await apply(system, s, action, task);

    const [row] = await tx
      .update(suggestions)
      .set({
        state: edited ? "edited" : "accepted",
        appliedAction: edited ? action : null,
        result: made.length ? { tasks: made } : null,
        resolvedAt: new Date(),
      })
      .where(eq(suggestions.id, s.id))
      .returning();
    // Another pending split (or criteria) of this card would apply the same work twice.
    if (task && CHECKLIST_KINDS.has(s.kind)) {
      const siblings = await tx
        .select({ id: suggestions.id })
        .from(suggestions)
        .where(
          and(
            eq(suggestions.taskId, task.id),
            eq(suggestions.kind, s.kind),
            eq(suggestions.state, "pending"),
            ne(suggestions.id, s.id),
          ),
        );
      await obsoleteSuggestions(
        inTx,
        siblings.map((r) => r.id),
        "superseded",
      );
    }
    await record({
      action: "suggestion.accepted",
      entityType: "suggestion",
      entityId: s.id,
      projectId: s.projectId,
      taskId: s.taskId,
      suggestionId: s.id,
      diff: { kind: s.kind, origin: s.origin, edited, tasks: made },
    });
    return row;
  });
  return (await withTargets(svc, [accepted]))[0];
}

/** Applies an action; returns the refs of the cards it created. */
async function apply(
  system: ServiceContext,
  s: Suggestion,
  action: Record<string, unknown>,
  task: Task | undefined,
): Promise<string[]> {
  const refOf = async (created: Task) => {
    const project = created.projectId ? await findProject(system.db, created.projectId) : null;
    return formatTaskRef(created, project?.key);
  };
  const addCriteria = async (taskId: string, criteria: string[] | undefined) => {
    for (const text of criteria ?? []) await addChecklistItem(system, taskId, { text });
  };
  switch (s.kind) {
    case "create_task": {
      const a = action as SuggestionAction<"create_task">;
      const created = await createTask(system, {
        project: s.projectId ?? undefined,
        title: a.title,
        descriptionMd: a.descriptionMd,
        priority: a.priority,
        // An Inbox card has no status to pick.
        status: s.projectId ? a.status : undefined,
      });
      await addCriteria(created.id, a.criteria);
      return [await refOf(created)];
    }
    case "update_task": {
      await updateTask(system, task!.id, action as SuggestionAction<"update_task">);
      return [];
    }
    case "move_task": {
      const a = action as SuggestionAction<"move_task">;
      if (task!.projectId === null) {
        throw validationFailed([
          { path: ["status"], message: "Triage the card into a project first" },
        ]);
      }
      await updateTask(system, task!.id, { status: a.status });
      return [];
    }
    case "add_criteria": {
      await addCriteria(task!.id, (action as SuggestionAction<"add_criteria">).criteria);
      return [];
    }
    case "split_task": {
      const a = action as SuggestionAction<"split_task">;
      const parent = await refOf(task!);
      const refs: string[] = [];
      for (const part of a.tasks) {
        const note = `Parte de ${parent}.`;
        const created = await createTask(system, {
          project: task!.projectId ?? undefined,
          title: part.title,
          descriptionMd: part.descriptionMd ? `${part.descriptionMd}\n\n${note}` : note,
        });
        await addCriteria(created.id, part.criteria);
        refs.push(await refOf(created));
      }
      // The parent stays (a plan card is the brain's); its history points at the parts. No
      // dependency is added: that would take the dependency lock after these row locks.
      await addComment(system, task!.id, { bodyMd: `Quebrado em subtarefas: ${refs.join(", ")}.` });
      return refs;
    }
    case "note":
      return [];
  }
}

/** Why Doozy (not João) closed a pending suggestion. */
export type ObsoleteReason = "superseded" | "no_longer_applies";

/**
 * Closes pending suggestions that no longer apply (T3.5): the card they name isn't a candidate any
 * more, the card changed and a new run replaced them, or a sibling was accepted. They are
 * `dismissed` by the `system` actor with `result.obsolete`, so the screens say "Obsoleta", and
 * their fingerprint is freed (rewritten to the row's own): unlike João's dismissal, it doesn't keep
 * the same proposal from coming back. Rows no longer pending are left alone.
 */
export async function obsoleteSuggestions(
  svc: ServiceContext,
  ids: string[],
  reason: ObsoleteReason,
): Promise<number> {
  if (ids.length === 0) return 0;
  const system: ServiceContext = { db: svc.db, actor: SYSTEM_ACTOR };
  return withTransaction(system, async ({ tx, record }) => {
    const rows = await tx
      .update(suggestions)
      .set({
        state: "dismissed",
        fingerprint: sql`'obsolete:' || ${suggestions.id}::text`,
        result: { obsolete: true, reason },
        resolvedAt: new Date(),
      })
      .where(and(inArray(suggestions.id, ids), eq(suggestions.state, "pending")))
      .returning();
    for (const r of rows) {
      await record({
        action: "suggestion.obsoleted",
        entityType: "suggestion",
        entityId: r.id,
        projectId: r.projectId,
        taskId: r.taskId,
        suggestionId: r.id,
        diff: { kind: r.kind, origin: r.origin, reason },
      });
    }
    return rows.length;
  });
}

/** Dismisses a suggestion: it stays, with its fingerprint, so the same one isn't made again. */
export async function dismissSuggestion(svc: ServiceContext, id: string): Promise<SuggestionItem> {
  requireUserActor(svc);
  const dismissed = await withTransaction(svc, async ({ tx, record }) => {
    const s = await lockPending(tx, id);
    const [row] = await tx
      .update(suggestions)
      .set({ state: "dismissed", resolvedAt: new Date() })
      .where(eq(suggestions.id, s.id))
      .returning();
    await record({
      action: "suggestion.dismissed",
      entityType: "suggestion",
      entityId: s.id,
      projectId: s.projectId,
      taskId: s.taskId,
      suggestionId: s.id,
      diff: { kind: s.kind, origin: s.origin },
    });
    return row;
  });
  return (await withTargets(svc, [dismissed]))[0];
}
