import { z } from "zod";

import { TASK_STATUSES } from "@/lib/domain";
import type { Endpoint } from "@/server/api/endpoint";
import { ENDPOINTS } from "@/server/api/endpoints";
import { questionsQuery, searchQuery, suggestionsQuery } from "@/server/api/endpoints/misc";
import {
  addItemBody,
  commentBody,
  createTaskBody,
  linkBody,
  moveBody,
  reviewBody,
  tasksQuery,
  updateItemBody,
  updateTaskBody,
} from "@/server/api/endpoints/tasks";
import type { Serializers } from "@/server/api/serialize";
import type { ReviewDeps } from "@/server/github/pr-review";
import type * as S from "@/server/api/schemas";
import type { AiRuntime } from "@/server/services/ai";
import { withTransaction, type ServiceContext } from "@/server/services/context";
import type { GapReader } from "@/server/services/gap-analysis";
import { validationFailed } from "@/server/services/errors";

type Out<T extends z.ZodType> = z.output<T>;
type TaskOut = Out<typeof S.taskResponse>;
type TaskDetailOut = Out<typeof S.taskDetailResponse>;

export type ToolContext = {
  svc: ServiceContext;
  out: Serializers;
  ai: () => AiRuntime;
  reviewer: () => ReviewDeps;
  github: () => GapReader | null;
};

/** What a tool answers: a short text for the model plus the API's JSON. */
export type ToolAnswer = { text: string; data: Record<string, unknown> };

/**
 * One MCP tool (PRD 5.7). Inputs use the API's field names and rules; `run` calls the same
 * endpoint code as /api/v1, so the JSON is the API's.
 */
export type Tool = {
  name: string;
  title: string;
  description: string;
  scope: "read" | "write";
  /** Removes or replaces data (MCP `destructiveHint`). */
  destructive?: boolean;
  input: z.ZodObject;
  /** The endpoint whose `current` a version conflict carries. */
  conflictOf?: Endpoint;
  run: (ctx: ToolContext, input: never) => Promise<ToolAnswer>;
};

function tool<I extends z.ZodObject>(
  def: Omit<Tool, "input" | "run"> & {
    input: I;
    run: (ctx: ToolContext, input: z.output<I>) => Promise<ToolAnswer>;
  },
): Tool {
  return def as unknown as Tool;
}

const byId = (operationId: string): Endpoint => {
  const ep = ENDPOINTS.find((e) => e.operationId === operationId);
  if (!ep) throw new Error(`No endpoint ${operationId}`);
  return ep;
};

/** Runs an API endpoint with already-split input; the body goes through the endpoint's schema. */
async function call<T = unknown>(
  operationId: string,
  ctx: ToolContext,
  input: {
    params?: Record<string, string>;
    query?: object;
    body?: unknown;
    expectedVersion?: number;
  } = {},
): Promise<T> {
  const ep = byId(operationId);
  let body: unknown;
  if (ep.body) {
    const parsed = ep.body.safeParse(input.body ?? {});
    if (!parsed.success) {
      throw validationFailed(
        parsed.error.issues.map((i) => ({ path: i.path, message: i.message })),
      );
    }
    body = parsed.data;
  }
  return (await ep.run({
    svc: ctx.svc,
    out: ctx.out,
    params: input.params ?? {},
    query: (input.query ?? {}) as never,
    body: body as never,
    expectedVersion: input.expectedVersion,
    ai: ctx.ai,
    reviewer: ctx.reviewer,
    github: ctx.github,
  })) as T;
}

/** Drops undefined fields: a tool input's absent field must not reach a strict body as a key. */
const defined = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

const ref = z
  .string()
  .min(1)
  .max(80)
  .describe("The card: KEY-N (e.g. DOOZY-12; old keys work), INBOX-N, or its id");
const projectKey = z.string().min(1).max(80).describe("Project key (e.g. DOOZY), old key, or id");
const expectedVersion = z
  .int()
  .min(1)
  .optional()
  .describe(
    "The card's `version` you last read. If someone changed it since, the call fails with version_conflict and the current card, instead of overwriting their change.",
  );

// ---- text ----

const flags = (t: {
  status: string;
  priority: string;
  blocked?: boolean;
  due_date?: string | null;
}) =>
  [
    t.status,
    t.priority !== "none" ? t.priority : null,
    t.blocked ? "blocked" : null,
    t.due_date ? `due ${t.due_date}` : null,
  ]
    .filter(Boolean)
    .join(", ");

const taskLine = (t: {
  ref: string;
  title: string;
  status: string;
  priority: string;
  blocked?: boolean;
  due_date?: string | null;
}) => `${t.ref} [${flags(t)}] ${t.title}`;

function taskText(t: TaskDetailOut, verb?: string): string {
  const where = t.project ? `${t.project.key}${t.column ? ` / ${t.column.name}` : ""}` : "Inbox";
  const done = t.checklist.filter((i) => i.done).length;
  return [
    `${verb ? `${verb} ` : ""}${t.ref}: ${t.title}`,
    `${where} · ${flags(t)} · version ${t.version}`,
    t.plan_ref ? `Plan task: ${t.plan_ref}` : null,
    t.assignee ? `Assignee: ${t.assignee.name} (${t.assignee.type})` : null,
    t.blocked && t.blocked_reason ? `Blocked: ${t.blocked_reason}` : null,
    t.labels.length ? `Labels: ${t.labels.join(", ")}` : null,
    t.checklist.length ? `Checklist: ${done}/${t.checklist.length} done` : null,
    t.url,
  ]
    .filter(Boolean)
    .join("\n");
}

const listText = (count: number, noun: string, lines: string[], more = false) =>
  [
    count === 0
      ? `No ${noun}s.`
      : `${count} ${noun}${count === 1 ? "" : "s"}${more ? " (more: pass next_cursor as cursor)" : ""}:`,
    ...lines,
  ].join("\n");

// ---- input schemas ----

const listTasksInput = tasksQuery.extend({
  inbox: z.boolean().optional().describe("true: only Inbox cards (no project)"),
  blocked: z.boolean().optional(),
  limit: z.int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(200).optional().describe("next_cursor from the previous page"),
});

const searchInput = searchQuery.extend({
  q: z.string().min(1).max(200).describe("Words, or a KEY-N / INBOX-N"),
  limit: z.int().min(1).max(100).default(20),
});

const moveInput = z.object({ ref, ...moveBody.shape, expected_version: expectedVersion }).strict();

const checklistInput = z
  .object({
    ref,
    add: z
      .array(addItemBody.wire.shape.text)
      .max(50)
      .optional()
      .describe("Texts of new items, added at the end in this order"),
    update: z
      .array(z.object({ id: z.uuid(), ...updateItemBody.wire.shape }).strict())
      .max(50)
      .optional()
      .describe("Items to edit or tick: { id, text?, done? }; ids come from get_task's checklist"),
    remove: z.array(z.uuid()).max(50).optional().describe("Ids of items to remove"),
  })
  .strict();

// ---- tools ----

export const TOOLS: Tool[] = [
  tool({
    name: "list_projects",
    title: "List projects",
    description:
      "João's projects with card counts per status. Use it to find a project's key before creating or listing cards. Archived projects only with archived: true.",
    scope: "read",
    input: z
      .object({ archived: z.boolean().optional().describe("true: archived projects instead") })
      .strict(),
    run: async (ctx, input) => {
      const { data } = await call<{ data: Out<typeof S.projectSummaryResponse>[] }>(
        "listProjects",
        ctx,
        { query: { archived: input.archived } },
      );
      const lines = data.map((p) => {
        const counts = TASK_STATUSES.map((s) => `${s} ${p.counts[s]}`).join(", ");
        return `${p.key} — ${p.name}: ${counts}`;
      });
      return { text: listText(data.length, "project", lines), data: { data } };
    },
  }),
  tool({
    name: "get_project",
    title: "Get a project and its board",
    description:
      "A project with its columns in order and each column's cards in board order (archived cards left out). Use it to see the board, or to get column ids and the card ids that move_task's after_id / before_id take.",
    scope: "read",
    input: z.object({ key: projectKey }).strict(),
    run: async (ctx, input) => {
      const board = await call<Out<typeof S.boardResponse>>("getBoard", ctx, {
        params: { key: input.key },
      });
      const lines = board.columns.map(
        (c) =>
          `${c.name} (${c.status}, id ${c.id}): ${c.cards.length === 0 ? "empty" : c.cards.map((t) => `${t.ref} (id ${t.id})`).join(", ")}`,
      );
      return {
        text: [`${board.project.key} — ${board.project.name}`, ...lines].join("\n"),
        data: board,
      };
    },
  }),
  tool({
    name: "list_tasks",
    title: "List cards",
    description:
      "Cards, newest first, with filters (the same as GET /api/v1/tasks): project, inbox, status, priority, label, q (words, as in search), due_before (YYYY-MM-DD, inclusive), blocked, archived (default exclude). Paginated: pass next_cursor back as cursor.",
    scope: "read",
    input: listTasksInput,
    run: async (ctx, input) => {
      const page = await call<{ data: TaskOut[]; next_cursor: string | null }>("listTasks", ctx, {
        query: input,
      });
      return {
        text: listText(page.data.length, "card", page.data.map(taskLine), !!page.next_cursor),
        data: page,
      };
    },
  }),
  tool({
    name: "get_task",
    title: "Get a card",
    description:
      "A card in full: description, status, column, priority, due date, block, labels, checklist (with item ids), plan_ref, dependencies (the cards it waits on, with their status) and its most recent comments. Cards are cited as KEY-N (e.g. DOOZY-12); Inbox cards as INBOX-N.",
    scope: "read",
    input: z
      .object({
        ref,
        comments: z
          .int()
          .min(0)
          .max(50)
          .default(5)
          .describe("How many recent comments (default 5)"),
      })
      .strict(),
    run: async (ctx, input) => {
      const task = await call<TaskDetailOut>("getTask", ctx, { params: { ref: input.ref } });
      const { data: comments } = await call<{ data: Out<typeof S.commentResponse>[] }>(
        "listComments",
        ctx,
        { params: { ref: task.id } },
      );
      const recent = input.comments === 0 ? [] : comments.slice(-input.comments);
      const text = [
        taskText(task),
        task.dependencies.length
          ? `Waits on: ${task.dependencies.map((d) => `${d.ref} (${d.status})`).join(", ")}`
          : null,
        comments.length
          ? `Comments: ${comments.length}${recent.length < comments.length ? ` (last ${recent.length} included)` : ""}`
          : null,
      ]
        .filter(Boolean)
        .join("\n");
      return {
        text,
        data: { ...task, comment_count: comments.length, recent_comments: recent },
      };
    },
  }),
  tool({
    name: "create_task",
    title: "Create a card",
    description:
      "Creates a card in a project (project: its key, e.g. DOOZY) or, without project, in João's Inbox. It goes to the end of column_id, or of the first column with status (default backlog). Labels that don't exist yet are created in the project. Answers with the new card's KEY-N.",
    scope: "write",
    input: createTaskBody.wire,
    run: async (ctx, input) => {
      const task = await call<TaskDetailOut>("createTask", ctx, { body: defined(input) });
      return { text: taskText(task, "Created"), data: task };
    },
  }),
  tool({
    name: "update_task",
    title: "Edit a card",
    description:
      "Changes a card's title, description_md, priority, due_date (YYYY-MM-DD, null clears), labels (replaces them all), blocked (true needs blocked_reason) or status (moves it to the end of the first column with that status; to place it, use move_task). Send only the fields to change.",
    scope: "write",
    destructive: true,
    conflictOf: byId("updateTask"),
    input: z
      .object({ ref, ...updateTaskBody.wire.shape, expected_version: expectedVersion })
      .strict(),
    run: async (ctx, input) => {
      const { ref: target, expected_version, ...body } = input;
      const task = await call<TaskDetailOut>("updateTask", ctx, {
        params: { ref: target },
        body: defined(body),
        expectedVersion: expected_version,
      });
      return { text: taskText(task, "Updated"), data: task };
    },
  }),
  tool({
    name: "move_task",
    title: "Move a card",
    description:
      "Moves a card to a status (e.g. in_progress: the first column with it) or to a column_id (from get_project) — one of the two. Optionally right after after_id or right before before_id (card ids from get_project); otherwise at the end. Statuses: backlog, todo, in_progress (Fazendo), review, done. Inbox cards must be triaged in the app first.",
    scope: "write",
    conflictOf: byId("moveTask"),
    input: moveInput,
    run: async (ctx, input) => {
      const { ref: target, expected_version, ...body } = input;
      const task = await call<TaskDetailOut>("moveTask", ctx, {
        params: { ref: target },
        body: defined(body),
        expectedVersion: expected_version,
      });
      return { text: taskText(task, "Moved"), data: task };
    },
  }),
  tool({
    name: "add_comment",
    title: "Comment on a card",
    description:
      "Adds a Markdown comment to a card, signed with this token's name. Use it to report progress, findings or questions on the card.",
    scope: "write",
    input: z.object({ ref, ...commentBody.wire.shape }).strict(),
    run: async (ctx, input) => {
      const { ref: target, ...body } = input;
      const comment = await call<Out<typeof S.commentResponse>>("addComment", ctx, {
        params: { ref: target },
        body,
      });
      return { text: `Commented on ${target} (comment ${comment.id}).`, data: comment };
    },
  }),
  tool({
    name: "update_checklist",
    title: "Update a card's checklist",
    description:
      "Adds, edits/ticks and removes checklist items of one card, all or nothing. add: new item texts; update: [{ id, done?, text? }]; remove: item ids. Item ids come from get_task. Answers with the whole checklist.",
    scope: "write",
    destructive: true,
    input: checklistInput,
    run: async (ctx, input) => {
      const { add = [], update = [], remove = [] } = input;
      if (add.length + update.length + remove.length === 0) {
        throw validationFailed([
          { path: ["add"], message: "Nothing to do: send add, update or remove" },
        ]);
      }
      const task = await withTransaction(ctx.svc, async ({ svc }) => {
        const tx = { ...ctx, svc };
        const card = await call<TaskDetailOut>("getTask", tx, { params: { ref: input.ref } });
        const params = (id?: string) => ({ ref: card.id, ...(id ? { id } : {}) });
        for (const { id, ...body } of update) {
          await call("updateChecklistItem", tx, { params: params(id), body: defined(body) });
        }
        for (const id of remove) await call("removeChecklistItem", tx, { params: params(id) });
        for (const text of add)
          await call("addChecklistItem", tx, { params: params(), body: { text } });
        return call<TaskDetailOut>("getTask", tx, { params: params() });
      });
      const lines = task.checklist.map((i) => `[${i.done ? "x" : " "}] ${i.text} (id ${i.id})`);
      return {
        text: [`${task.ref} checklist:`, ...(lines.length ? lines : ["(empty)"])].join("\n"),
        data: { ref: task.ref, version: task.version, checklist: task.checklist },
      };
    },
  }),
  tool({
    name: "search",
    title: "Search cards",
    description:
      "Searches every project and the Inbox: words over title, description and comments (Portuguese, accents ignored, the last word as a prefix), or a KEY-N / INBOX-N, which comes first. Filters: project, status, priority, label, archived (default include).",
    scope: "read",
    input: searchInput,
    run: async (ctx, input) => {
      const { data } = await call<{ data: Out<typeof S.searchResultResponse>[] }>("search", ctx, {
        query: input,
      });
      const lines = data.map(
        (r) => `${taskLine(r)}${r.snippet ? ` — ${r.snippet.replace(/[⟦⟧]/g, "")}` : ""}`,
      );
      return { text: listText(data.length, "result", lines), data: { data } };
    },
  }),
  tool({
    name: "get_today",
    title: "Hoje: what needs attention today",
    description:
      "João's Hoje view across projects: cards in progress, blocked, overdue, due within 3 days, and the Inbox, grouped by project. Done cards never show. Use it to answer \"what's going on\" or to pick what to work on.",
    scope: "read",
    input: z.object({}).strict(),
    run: async (ctx) => {
      const today = await call<Out<typeof S.todayResponse>>("getToday", ctx);
      const c = today.counts;
      const lines = today.groups.flatMap((g) => [
        `${g.project ? `${g.project.key} — ${g.project.name}` : "Inbox"}:`,
        ...g.items.map(
          (t) => `  ${taskLine(t)}${t.reasons.length ? ` (${t.reasons.join(", ")})` : ""}`,
        ),
      ]);
      return {
        text: [
          `Hoje ${today.today}: ${c.in_progress} in progress, ${c.blocked} blocked, ${c.overdue} overdue, ${c.due_soon} due soon, ${c.inbox} in the Inbox.`,
          ...lines,
        ].join("\n"),
        data: today,
      };
    },
  }),
  tool({
    name: "list_questions",
    title: "List the brains' open questions",
    description:
      'Questions from each project\'s brain (its questions file, imported with the plan), in project then file order. By default only the unanswered ones (open, or partially answered). waiting_on: "J" gives João\'s queue ("Precisa de mim"); project narrows to one project; state: open, partial, answered, unanswered (default) or all. Read-only: questions are answered in the brain, not here. Plan pendencies cite them as P<n>.',
    scope: "read",
    input: questionsQuery,
    run: async (ctx, input) => {
      const { data } = await call<{ data: Out<typeof S.questionResponse>[] }>(
        "listQuestions",
        ctx,
        { query: input },
      );
      const lines = data.map((q) => {
        const cited = q.cited_by.length
          ? ` — cited by ${q.cited_by.map((c) => c.ref).join(", ")}`
          : "";
        return `${q.project.key} ${q.ref} [${q.state}${q.who ? `, ${q.who}` : ""}] ${oneLineText(q.question_md)}${cited}`;
      });
      return { text: listText(data.length, "question", lines), data: { data } };
    },
  }),
  tool({
    name: "list_suggestions",
    title: "List suggestions from the AI and the rules",
    description:
      "What Doozy's AI (or its rules: origin brain_health) proposes, newest first: create, update or move a card, add criteria, split a card, or a note. By default only the pending ones; state: pending, accepted, edited, dismissed, resolved or all; project narrows to one project. Read-only: only João accepts, edits or dismisses suggestions, in the app.",
    scope: "read",
    input: suggestionsQuery,
    run: async (ctx, input) => {
      const { data } = await call<{ data: Out<typeof S.suggestionResponse>[] }>(
        "listSuggestions",
        ctx,
        { query: input },
      );
      const lines = data.map(
        (s) =>
          `${s.project?.key ?? "—"}${s.task ? ` ${s.task.ref}` : ""} [${s.kind}, ${s.origin}, ${s.state}] ${oneLineText(s.rationale)}`,
      );
      return { text: listText(data.length, "suggestion", lines), data: { data } };
    },
  }),
  tool({
    name: "get_digest",
    title: "Get the latest weekly digest",
    description:
      "The newest weekly digest (RF-44): the general one, or a project's (project: its key). What was done in the week (Monday to Sunday, São Paulo), what is blocked, next steps, risks, the suggestions it made, and the projects stalled for more than 14 days. Made every Monday for each project with AI analysis on. Read-only.",
    scope: "read",
    input: z.object({ project: projectKey.optional() }).strict(),
    run: async (ctx, input) => {
      const { data } = await call<{ data: Out<typeof S.digestResponse>[] }>("listDigests", ctx, {
        query: { project: input.project ?? "general", weeks: 1 },
      });
      const d = data[0];
      if (!d) {
        return {
          text: `No weekly digest ${input.project ? `for ${input.project} ` : ""}yet.`,
          data: { digest: null },
        };
      }
      const section = (title: string, items: Array<{ text: string }>) =>
        items.length ? [`${title}:`, ...items.map((i) => `- ${oneLineText(i.text)}`)] : [];
      const lines = [
        `${d.project ? d.project.key : "General"} digest, week of ${d.week_start} [${d.status}]`,
        ...(d.content
          ? [
              oneLineText(d.content.summary),
              ...section("Done", d.content.done),
              ...section("Blocked", d.content.blocked),
              ...section("Next steps", d.content.next_steps),
              ...section("Risks", d.content.risks),
            ]
          : d.error
            ? [`Not generated: ${d.error}`]
            : []),
        ...(d.stalled.length
          ? [`Stalled: ${d.stalled.map((s) => `${s.key} (${s.days} days)`).join(", ")}`]
          : []),
      ];
      return { text: lines.join("\n"), data: { digest: d } };
    },
  }),
  tool({
    name: "next_task",
    title: "Pick the next card to work on",
    description:
      "The card to work on next in a project, by rule (no AI): the first open card, in order of plan phase, then plan ref (T2.10 → phase 2, task 10), then card number, that is not done in the plan (a divergence), not blocked, has every dependency done (in Doozy or in the plan; archived ones don't count), has no open pendency (one that cites no question, or cites a question not answered), is not in review and is not taken by someone else (in progress with another assignee active on it in the last 24 h, or in progress with no assignee). Answers with the card, the reason for the choice, and why each card before it was skipped. It doesn't take the card: call claim_task next, then get_task_prompt.",
    scope: "read",
    input: z.object({ project: projectKey }).strict(),
    run: async (ctx, input) => {
      const next = await call<Out<typeof S.nextTaskResponse>>("nextTask", ctx, {
        params: { key: input.project },
      });
      const skipped = next.skipped.map(
        (s) => `  ${s.plan_ref ? `${s.plan_ref} (${s.ref})` : s.ref}: ${s.why.join("; ")}`,
      );
      return {
        text: [
          next.task ? taskText(next.task, "Next:") : "No card is ready.",
          `Why: ${next.reason}`,
          ...(skipped.length ? ["Skipped:", ...skipped] : []),
        ].join("\n"),
        data: next,
      };
    },
  }),
  tool({
    name: "claim_task",
    title: "Take a card",
    description:
      "Marks a card as yours before you start on it: it goes to in_progress with you (this token) as its assignee, and a comment on the card says you took it. Fails with conflict when it is done, blocked or archived, or when it is in progress with another agent as assignee who did something on it in the last 24 h (details.free_after says when it frees up); pick another card then (next_task). Claiming a card you already have in progress changes nothing.",
    scope: "write",
    input: z.object({ ref }).strict(),
    run: async (ctx, input) => {
      const r = await call<Out<typeof S.claimResponse>>("claimTask", ctx, {
        params: { ref: input.ref },
      });
      const verb = !r.claimed
        ? "Already yours:"
        : r.taken_from
          ? "Claimed (taken from an idle claim by " + r.taken_from.name + "):"
          : "Claimed";
      return { text: taskText(r.task, verb), data: r };
    },
  }),
  tool({
    name: "get_task_prompt",
    title: "Get a card's prompt for an agent",
    description:
      "The ready-made prompt to work on a card (PRD 5.13), the same text as the card's \"Copiar prompt para agente\": what to read first, the plan's prompt (or the card's description), acceptance criteria and checklist, pendencies with their questions' state, and to call claim_task and cite the plan ref (e.g. T2.10) in the branch name and PR title. Project cards only.",
    scope: "read",
    input: z.object({ ref }).strict(),
    run: async (ctx, input) => {
      const r = await call<Out<typeof S.taskPromptResponse>>("getTaskPrompt", ctx, {
        params: { ref: input.ref },
      });
      return { text: r.prompt, data: r };
    },
  }),
  tool({
    name: "link_pull_request",
    title: "Link a pull request to a card",
    description:
      "Links a GitHub PR (url: https://github.com/owner/repo/pull/N) to a card by hand, when the PR's title and branch don't cite the card (a PR titled or branched with the card's KEY-N or plan ref links itself). Doozy doesn't call GitHub here: the PR's state shows once GitHub sends an event for it, and its merge then moves the card like any PR of the card. title: optional, shown until then. Linking it again changes nothing.",
    scope: "write",
    input: z.object({ ref, ...linkBody.wire.shape }).strict(),
    run: async (ctx, input) => {
      const { ref: target, ...body } = input;
      const r = await call<Out<typeof S.linkPullRequestResponse>>("linkPullRequest", ctx, {
        params: { ref: target },
        body: defined(body),
      });
      return {
        text: `${r.created ? "Linked" : "Already linked:"} ${r.link.repo}#${r.link.ref} to ${r.task.ref} (${r.link.url}).`,
        data: r,
      };
    },
  }),
  ...aiTools(),
  tool({
    name: "review_pull_request",
    title: "Review a card's PR against its acceptance criteria",
    description:
      "The criteria reviewer (AI, T3.6): reads the card's linked PR diff (pr: its number, when the card has several; default its most recent) and judges each acceptance criterion as met, not_met or unverifiable, with evidence (file:line). The result is commented on the card (and on the PR if the project's option is on). Takes up to a few minutes. One review per PR head commit: asking again without a new push returns the same review (reused: true) without calling the AI. Refused (conflict) when the project's AI option is off, the card has no criteria or no linked PR, or the PR isn't in the project's app repo.",
    scope: "write",
    input: z.object({ ref, ...reviewBody.shape }).strict(),
    run: async (ctx, input) => {
      const { ref: target, ...body } = input;
      const r = await call<Out<typeof S.reviewPullRequestResponse>>("reviewPullRequest", ctx, {
        params: { ref: target },
        body: defined(body),
      });
      const v = r.review;
      const count = (verdict: string) => v.criteria.filter((c) => c.verdict === verdict).length;
      const lines =
        v.status === "done"
          ? [
              `${v.task}: ${v.repo}#${v.pr_number} at ${v.head_sha.slice(0, 7)}${r.reused ? " (reviewed before)" : ""}: ${count("met")} met, ${count("not_met")} not met, ${count("unverifiable")} unverifiable.`,
              ...v.criteria.map(
                (c) =>
                  `${c.criterion}. [${c.verdict}] ${oneLineText(c.text, 120)}${c.evidence[0] ? ` (${c.evidence[0].file}${c.evidence[0].line ? `:${c.evidence[0].line}` : ""})` : ""}`,
              ),
            ]
          : [
              `${v.task}: review of ${v.repo}#${v.pr_number} is ${v.status}${v.error ? ` (${v.error})` : ""}.`,
            ];
      return { text: lines.join("\n"), data: r };
    },
  }),
];

/**
 * T3.5: the AI actions. Each creates pending suggestions only (never applies them: João accepts
 * in the app), costs from the month's AI budget, and needs the project's AI analysis on.
 */
function aiTools(): Tool[] {
  type Result = Out<typeof S.aiActionResponse>;
  const text = (r: Result) => {
    const lines = r.suggestions.map(
      (s) =>
        `${s.task ? `${s.task.ref} ` : ""}[${s.kind}] ${oneLineText(s.rationale, 400)} (suggestion ${s.id})`,
    );
    const head = r.reused
      ? "An earlier pending suggestion still applies (the AI wasn't called again):"
      : r.created > 0
        ? `Suggested (pending: João accepts or dismisses it in the app; cost US$ ${r.run?.cost_usd.toFixed(4) ?? "0"}):`
        : r.suggestions.length
          ? "The AI proposed the same as a suggestion already pending:"
          : "Nothing new: the AI repeated a suggestion João already dismissed.";
    return [head, ...lines].join("\n");
  };
  const NOTE =
    " Creates a pending suggestion only: nothing changes until João accepts it in the app. Uses the month's AI budget, so call it when the answer matters, not in a loop. Fails with conflict when the project's AI analysis is off (details.reason ai_not_enabled), the project is archived (ai_project_archived), or the monthly cap is reached (ai_budget_reached). A still-valid pending suggestion from an earlier call is returned instead, at no cost.";
  return [
    tool({
      name: "suggest_next_task",
      title: "Ask the AI which card should be next",
      description:
        "The AI's pick among next_task's first ready cards (up to 5), weighing priority, due date, risk, dependencies and the brain's questions, with the reason. Unlike next_task (a rule, free), this calls the model. The suggestion moves the card to todo when it's in the backlog, or is a note naming it." +
        NOTE,
      scope: "write",
      input: z.object({ project: projectKey }).strict(),
      run: async (ctx, input) => {
        const r = await call<Result>("suggestNextTask", ctx, { params: { key: input.project } });
        return { text: text(r), data: r };
      },
    }),
    tool({
      name: "suggest_split",
      title: "Ask the AI to split a card",
      description:
        "Proposes splitting a project card into 2–6 subtasks in the plan's format (title, prompt, acceptance criteria). If João accepts, the parts become cards in the same project and the card stays." +
        NOTE,
      scope: "write",
      input: z.object({ ref }).strict(),
      run: async (ctx, input) => {
        const r = await call<Result>("suggestSplit", ctx, { params: { ref: input.ref } });
        return { text: text(r), data: r };
      },
    }),
    tool({
      name: "suggest_criteria",
      title: "Ask the AI to write a card's acceptance criteria",
      description:
        "Proposes 1–10 verifiable acceptance criteria for a manual card (or a plan card whose plan has none); if João accepts, they're added to its checklist. Plan cards with criteria are refused (criteria_in_plan): the brain owns them." +
        NOTE,
      scope: "write",
      input: z.object({ ref }).strict(),
      run: async (ctx, input) => {
        const r = await call<Result>("suggestCriteria", ctx, { params: { ref: input.ref } });
        return { text: text(r), data: r };
      },
    }),
    tool({
      name: "suggest_gaps",
      title: "Ask the AI what a project is missing",
      description:
        "\"O que está faltando\": the AI compares the project's brain (PRD, plan, ADRs, questions, brain health) with its app repo (file tree, key files, CI) and proposes up to 10 concrete gaps (missing tests, CI, deploy, security, LGPD, decisions without an ADR), each as a create_task suggestion with the reason and a card in the plan's format. Gaps João dismissed or accepted before are never proposed again; earlier pending ones the AI finds resolved are closed. Reads GitHub and calls the model: a heavier call than the others, run it on request, not routinely." +
        NOTE.replace(/ A still-valid pending suggestion.*$/, ""),
      scope: "write",
      input: z.object({ project: projectKey }).strict(),
      run: async (ctx, input) => {
        type Gaps = Out<typeof S.gapAnalysisResponse>;
        const r = await call<Gaps>("suggestGaps", ctx, { params: { key: input.project } });
        const lines = r.suggestions.map(
          (s) => `- ${oneLineText(s.rationale, 400)} (suggestion ${s.id})`,
        );
        const head =
          r.created > 0
            ? `${r.created} gap(s) suggested (pending: João accepts or dismisses them in the app; cost US$ ${r.run?.cost_usd.toFixed(4) ?? "0"}):`
            : r.suggestions.length
              ? "No new gap: the ones found are already pending:"
              : "No new gap (anything found had already been dismissed or accepted).";
        const tail = [
          r.skipped
            ? `${r.skipped} skipped: João already dismissed or accepted the same gap.`
            : null,
          r.obsoleted ? `${r.obsoleted} earlier pending gap(s) closed as resolved.` : null,
        ].filter((l): l is string => l !== null);
        return { text: [head, ...lines, ...tail].join("\n"), data: r };
      },
    }),
  ];
}

/** Markdown on one line, without emphasis markers, for a list item. */
function oneLineText(md: string, max = 160): string {
  const text = md
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
