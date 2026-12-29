import { z } from "zod";

import { TASK_PRIORITIES, TASK_STATUSES } from "@/lib/domain";
import { commentInput } from "@/lib/schemas/comment";
import {
  addChecklistItemInput,
  createTaskInput,
  reorderChecklistInput,
  triageTaskInput,
  triageTasksInput,
  updateChecklistItemInput,
  updateTaskInput,
} from "@/lib/schemas/task";
import { listTaskActivity } from "@/server/services/activity";
import { requestPrReview } from "@/server/github/pr-review";
import { claimTask } from "@/server/services/agent-work";
import { linkPullRequest, linkPullRequestInput } from "@/server/services/github-links";
import { getTaskPrompt } from "@/server/services/task-plan";
import { addComment, deleteComment, listComments, updateComment } from "@/server/services/comments";
import type { ServiceContext } from "@/server/services/context";
import { addDependency, dependencyInput, removeDependency } from "@/server/services/dependencies";
import { notFound, validationFailed } from "@/server/services/errors";
import { getProject } from "@/server/services/projects";
import { listTasks } from "@/server/services/task-list";
import {
  addChecklistItem,
  archiveTask,
  createTask,
  deleteTask,
  getTask,
  moveTask,
  removeChecklistItem,
  reorderChecklist,
  triageTask,
  triageTasks,
  unarchiveTask,
  updateChecklistItem,
  updateTask,
} from "@/server/services/tasks";

import { snakeInput } from "../case";
import { endpoint, type Endpoint } from "../endpoint";
import * as S from "../schemas";
import { checklistItemOf, cursor, limit, queryBool } from "./shared";

export const createTaskBody = snakeInput(createTaskInput);
export const updateTaskBody = snakeInput(updateTaskInput);
const triageBody = snakeInput(triageTaskInput);
const triageManyBody = snakeInput(triageTasksInput);
export const commentBody = snakeInput(commentInput);
export const addItemBody = snakeInput(addChecklistItemInput);
export const updateItemBody = snakeInput(updateChecklistItemInput);
const reorderItemsBody = snakeInput(reorderChecklistInput);
const dependencyBody = snakeInput(dependencyInput);
export const linkBody = snakeInput(linkPullRequestInput);
export const reviewBody = z
  .object({
    pr: z.int().min(1).optional().meta({
      description: "The PR number, when the card has several; default: its most recent",
    }),
  })
  .strict();

export const moveBody = z
  .object({
    column_id: z.uuid().optional().meta({ description: "A column of the card's project" }),
    status: z
      .enum(TASK_STATUSES)
      .optional()
      .meta({ description: "Instead of column_id: the first column with this status" }),
    after_id: z.uuid().nullish().meta({ description: "The card it goes right after" }),
    before_id: z.uuid().nullish().meta({ description: "The card it goes right before" }),
  })
  .strict()
  .refine((b) => (b.column_id === undefined) !== (b.status === undefined), {
    message: "Send column_id or status (one of them)",
  });

export const tasksQuery = z
  .object({
    project: z.string().min(1).optional().meta({ description: "Key, old key or id" }),
    inbox: queryBool.optional().meta({ description: "true: only Inbox cards" }),
    status: z.enum(TASK_STATUSES).optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    label: z.string().min(1).max(40).optional(),
    q: z.string().max(200).optional().meta({ description: "Words, as in search" }),
    due_before: z.iso.date().optional().meta({ description: "Due on or before (YYYY-MM-DD)" }),
    blocked: queryBool.optional(),
    archived: z
      .enum(["include", "exclude", "only"])
      .optional()
      .meta({ description: "Default: exclude" }),
    limit,
    cursor,
  })
  .strict();

const detail = async (svc: ServiceContext, ref: string) => getTask(svc, ref);

/** A comment of the card in the URL. */
async function commentOf(svc: ServiceContext, taskRef: string, commentId: string) {
  const found = (await listComments(svc, taskRef)).find((c) => c.id === commentId);
  if (!found) throw notFound("comment", commentId);
  return found;
}

const tag = "Tasks";

const CURRENT_TASK: Endpoint["current"] = async ({ svc, params, out }) =>
  out.taskDetail(await getTask(svc, params.ref));
const CURRENT_COMMENT: Endpoint["current"] = async ({ svc, params, out }) =>
  out.comment(await commentOf(svc, params.ref, params.id));
const CURRENT_ITEM: Endpoint["current"] = async ({ svc, params, out }) =>
  out.checklistItem((await checklistItemOf(svc, params.ref, params.id)).item);

export const taskEndpoints = [
  endpoint({
    method: "GET",
    path: "/tasks",
    operationId: "listTasks",
    tag,
    summary: "List cards, with filters",
    description: "Newest first. Archived cards are left out unless `archived` says otherwise.",
    scope: "read",
    query: tasksQuery,
    response: S.listOf(S.taskResponse, true),
    run: async ({ svc, query, out }) => {
      const { due_before: dueBefore, ...rest } = query;
      const page = await listTasks(svc, { ...rest, dueBefore });
      return { data: page.items.map(out.task), next_cursor: page.nextCursor };
    },
  }),
  endpoint({
    method: "POST",
    path: "/tasks",
    operationId: "createTask",
    tag,
    summary: "Create a card",
    description:
      "In a project (`project`: key or id) or, without one, in the Inbox. It goes to the end of `column_id`, or of the first column of `status` (default backlog). Takes `Idempotency-Key`.",
    scope: "write",
    body: createTaskBody.wire,
    response: S.taskDetailResponse,
    status: 201,
    idempotent: true,
    run: async ({ svc, body, out }) => {
      const task = await createTask(svc, createTaskBody.toService(body));
      return out.taskDetail(await detail(svc, task.id));
    },
  }),
  endpoint({
    method: "POST",
    path: "/tasks/triage",
    operationId: "triageTasks",
    tag,
    summary: "Send several Inbox cards to a project",
    description: "All or nothing. Numbers follow the Inbox order.",
    scope: "write",
    body: triageManyBody.wire,
    response: S.listOf(S.taskDetailResponse),
    run: async ({ svc, body, out }) => {
      const moved = await triageTasks(svc, triageManyBody.toService(body));
      const details = [];
      for (const t of moved) details.push(out.taskDetail(await detail(svc, t.id)));
      return { data: details };
    },
  }),
  endpoint({
    method: "GET",
    path: "/tasks/{ref}",
    operationId: "getTask",
    tag,
    summary: "Get a card",
    description: "`ref`: KEY-N (old keys too), INBOX-N or the id.",
    scope: "read",
    response: S.taskDetailResponse,
    run: async ({ svc, params, out }) => out.taskDetail(await detail(svc, params.ref)),
  }),
  endpoint({
    method: "PATCH",
    path: "/tasks/{ref}",
    operationId: "updateTask",
    tag,
    summary: "Edit a card",
    description:
      "Changing `status` moves it to the end of the first column with that status. Blocking needs `blocked_reason`. `labels` replaces the card's labels.",
    scope: "write",
    body: updateTaskBody.wire,
    response: S.taskDetailResponse,
    ifMatch: true,
    current: CURRENT_TASK,
    run: async ({ svc, params, body, expectedVersion, out }) => {
      const after = await updateTask(svc, params.ref, updateTaskBody.toService(body), {
        expectedVersion,
      });
      return out.taskDetail(await detail(svc, after.id));
    },
  }),
  endpoint({
    method: "DELETE",
    path: "/tasks/{ref}",
    operationId: "deleteTask",
    tag,
    summary: "Delete a card for good",
    description: "To take it off the board but keep it, archive it.",
    scope: "write",
    response: null,
    ifMatch: true,
    current: CURRENT_TASK,
    run: async ({ svc, params, expectedVersion }) => {
      await deleteTask(svc, params.ref, { expectedVersion });
    },
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/move",
    operationId: "moveTask",
    tag,
    summary: "Move a card",
    description:
      "To `column_id` or to the first column of `status`, after `after_id` or before `before_id` (hints: a neighbour that moved away is skipped), else at the end.",
    scope: "write",
    body: moveBody,
    response: S.taskDetailResponse,
    ifMatch: true,
    current: CURRENT_TASK,
    run: async ({ svc, params, body, expectedVersion, out }) => {
      let columnId = body.column_id;
      if (!columnId) {
        const task = await detail(svc, params.ref);
        if (!task.project) {
          throw validationFailed([
            { path: ["status"], message: "An Inbox card has no columns; triage it first" },
          ]);
        }
        const columns = (await getProject(svc, task.project.id)).columns;
        columnId = columns.find((c) => c.status === body.status)?.id;
        if (!columnId) throw notFound("column", String(body.status));
      }
      const after = await moveTask(
        svc,
        params.ref,
        { columnId, afterId: body.after_id, beforeId: body.before_id },
        { expectedVersion },
      );
      return out.taskDetail(await detail(svc, after.id));
    },
  }),
  ...(["archive", "unarchive"] as const).map((verb) =>
    endpoint({
      method: "POST",
      path: `/tasks/{ref}/${verb}`,
      operationId: `${verb}Task`,
      tag,
      summary: verb === "archive" ? "Archive a card" : "Unarchive a card",
      description: verb === "archive" ? "Off the board, still in search." : undefined,
      scope: "write",
      response: S.taskDetailResponse,
      ifMatch: true,
      current: CURRENT_TASK,
      run: async ({ svc, params, expectedVersion, out }) => {
        const fn = verb === "archive" ? archiveTask : unarchiveTask;
        const after = await fn(svc, params.ref, { expectedVersion });
        return out.taskDetail(await detail(svc, after.id));
      },
    }),
  ),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/triage",
    operationId: "triageTask",
    tag,
    summary: "Send an Inbox card to a project",
    description: "It gets the project's next KEY-N, at the end of backlog.",
    scope: "write",
    body: triageBody.wire,
    response: S.taskDetailResponse,
    ifMatch: true,
    current: CURRENT_TASK,
    run: async ({ svc, params, body, expectedVersion, out }) => {
      const after = await triageTask(svc, params.ref, triageBody.toService(body), {
        expectedVersion,
      });
      return out.taskDetail(await detail(svc, after.id));
    },
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/claim",
    operationId: "claimTask",
    tag: "Agents",
    summary: "Take a card to work on it",
    description:
      "The card goes to in progress with the caller as its assignee, and the caller comments that it took it. `conflict` when it is done, blocked, archived or in an archived project, or when it is in progress with someone else as assignee who did something on it in the last 24 h (`details.free_after` says when it frees up). Out of in progress, an assignee holds nothing. João's session may take a card at any time. Claiming a card you already have in progress changes nothing (`claimed: false`).",
    scope: "write",
    response: S.claimResponse,
    run: async ({ svc, params, out }) => {
      const r = await claimTask(svc, params.ref);
      return { task: out.taskDetail(r.task), claimed: r.claimed, taken_from: r.takenFrom };
    },
  }),
  endpoint({
    method: "GET",
    path: "/tasks/{ref}/prompt",
    operationId: "getTaskPrompt",
    tag: "Agents",
    summary: "The card's prompt for an agent",
    description:
      "PRD 5.13: the same text as the card's \"Copiar prompt para agente\": the plan's prompt (or the description), acceptance criteria and checklist, pendencies with their questions' state, and what to call and cite. Project cards only.",
    scope: "read",
    response: S.taskPromptResponse,
    run: async ({ svc, params }) => {
      const { task, prompt } = await getTaskPrompt(svc, params.ref);
      return { ref: task.ref, plan_ref: task.planRef, prompt };
    },
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/pull-requests",
    operationId: "linkPullRequest",
    tag: "Agents",
    summary: "Link a pull request to the card",
    description:
      "For a PR whose title and branch don't cite the card. `url`: https://github.com/owner/repo/pull/N. Doozy doesn't call GitHub: the link's `state` stays null until GitHub sends an event for the PR (then the merge moves the card, as for a PR that cites it). Linking it again changes nothing.",
    scope: "write",
    body: linkBody.wire,
    response: S.linkPullRequestResponse,
    run: async ({ svc, params, body, out }) => {
      const { link, created } = await linkPullRequest(svc, params.ref, linkBody.toService(body));
      const task = await detail(svc, params.ref);
      return { task: out.taskDetail(task), link: out.taskLink(link), created };
    },
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/review",
    operationId: "reviewPullRequest",
    tag: "Agents",
    summary: "Review the card's PR against its acceptance criteria",
    description:
      "The criteria reviewer (AI): reads the card's PR diff from GitHub (the one given in `pr`, or its most recent; cited by its title or branch, or linked by hand) and judges each criterion (the plan's, then the checklist) as met, not_met or unverifiable, with evidence (file and line). The result is a comment on the card, and on the PR when the project's option is on. Synchronous: answers when the review ends (up to a few minutes). One review per head commit: asking again for a reviewed commit answers it again (`reused`) without calling the AI. `conflict` with `details.reason` when it can't run: ai_not_enabled (the project's AI option is off), no_criteria, no_pull_request, not_app_repo (the PR isn't in the project's app repo), ai_not_configured, github_not_configured, no_access.",
    scope: "write",
    body: reviewBody,
    response: S.reviewPullRequestResponse,
    run: async ({ svc, params, body, out, reviewer }) => {
      const { review, reused, ref } = await requestPrReview(svc, params.ref, body, reviewer());
      return { review: out.prReview(review, ref), reused };
    },
  }),
  endpoint({
    method: "GET",
    path: "/tasks/{ref}/activity",
    operationId: "listTaskActivity",
    tag,
    summary: "A card's history",
    description: "Every change to the card, its checklist and its comments, newest first.",
    scope: "read",
    query: z.object({ limit, cursor }).strict(),
    response: S.listOf(S.activityResponse, true),
    run: async ({ svc, params, query, out }) => {
      const page = await listTaskActivity(svc, params.ref, query);
      return { data: page.items.map(out.activity), next_cursor: page.nextCursor };
    },
  }),
  endpoint({
    method: "GET",
    path: "/tasks/{ref}/comments",
    operationId: "listComments",
    tag: "Comments",
    summary: "A card's comments, oldest first",
    scope: "read",
    response: S.listOf(S.commentResponse),
    run: async ({ svc, params, out }) => ({
      data: (await listComments(svc, params.ref)).map(out.comment),
    }),
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/dependencies",
    operationId: "addDependency",
    tag,
    summary: "Make a card wait on another",
    description:
      '"Blocked by" (manual). `depends_on`: KEY-N or id, a card of a project. Refused when it would close a cycle (the message names it) or point at the card itself. Adding one that exists changes nothing. Answers with all of the card\'s dependencies.',
    scope: "write",
    body: dependencyBody.wire,
    response: S.listOf(S.dependencyResponse),
    run: async ({ svc, params, body, out }) => ({
      data: (await addDependency(svc, params.ref, dependencyBody.toService(body))).map(
        out.dependency,
      ),
    }),
  }),
  endpoint({
    method: "DELETE",
    path: "/tasks/{ref}/dependencies/{depends_on}",
    operationId: "removeDependency",
    tag,
    summary: "Remove a manual dependency",
    description:
      "`depends_on`: KEY-N or id. A dependency from the plan can't be removed here: change the plan in the brain.",
    scope: "write",
    response: null,
    run: async ({ svc, params }) => {
      await removeDependency(svc, params.ref, { dependsOn: params.depends_on });
    },
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/comments",
    operationId: "addComment",
    tag: "Comments",
    summary: "Comment on a card",
    description: "Markdown. The author is the caller (the token's name for agents).",
    scope: "write",
    body: commentBody.wire,
    response: S.commentResponse,
    status: 201,
    idempotent: true,
    run: async ({ svc, params, body, out }) =>
      out.comment(await addComment(svc, params.ref, commentBody.toService(body))),
  }),
  endpoint({
    method: "PATCH",
    path: "/tasks/{ref}/comments/{id}",
    operationId: "updateComment",
    tag: "Comments",
    summary: "Edit a comment",
    description: "Only its author can.",
    scope: "write",
    body: commentBody.wire,
    response: S.commentResponse,
    ifMatch: true,
    current: CURRENT_COMMENT,
    run: async ({ svc, params, body, expectedVersion, out }) => {
      await commentOf(svc, params.ref, params.id);
      return out.comment(
        await updateComment(svc, params.id, commentBody.toService(body), { expectedVersion }),
      );
    },
  }),
  endpoint({
    method: "DELETE",
    path: "/tasks/{ref}/comments/{id}",
    operationId: "deleteComment",
    tag: "Comments",
    summary: "Delete a comment",
    description: "Only its author can. Its text also leaves the history.",
    scope: "write",
    response: null,
    ifMatch: true,
    current: CURRENT_COMMENT,
    run: async ({ svc, params, expectedVersion }) => {
      await commentOf(svc, params.ref, params.id);
      await deleteComment(svc, params.id, { expectedVersion });
    },
  }),
  endpoint({
    method: "GET",
    path: "/tasks/{ref}/checklist",
    operationId: "listChecklist",
    tag: "Checklist",
    summary: "A card's checklist, in order",
    scope: "read",
    response: S.listOf(S.checklistItemResponse),
    run: async ({ svc, params, out }) => ({
      data: (await detail(svc, params.ref)).checklist.map(out.checklistItem),
    }),
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/checklist",
    operationId: "addChecklistItem",
    tag: "Checklist",
    summary: "Add a checklist item",
    description: "Goes to the end.",
    scope: "write",
    body: addItemBody.wire,
    response: S.checklistItemResponse,
    status: 201,
    idempotent: true,
    run: async ({ svc, params, body, out }) =>
      out.checklistItem(await addChecklistItem(svc, params.ref, addItemBody.toService(body))),
  }),
  endpoint({
    method: "PUT",
    path: "/tasks/{ref}/checklist/order",
    operationId: "reorderChecklist",
    tag: "Checklist",
    summary: "Reorder the checklist",
    description: "`item_ids`: every item, in the new order.",
    scope: "write",
    body: reorderItemsBody.wire,
    response: S.listOf(S.checklistItemResponse),
    run: async ({ svc, params, body, out }) => ({
      data: (await reorderChecklist(svc, params.ref, reorderItemsBody.toService(body))).map(
        out.checklistItem,
      ),
    }),
  }),
  endpoint({
    method: "PATCH",
    path: "/tasks/{ref}/checklist/{id}",
    operationId: "updateChecklistItem",
    tag: "Checklist",
    summary: "Edit or tick a checklist item",
    scope: "write",
    body: updateItemBody.wire,
    response: S.checklistItemResponse,
    ifMatch: true,
    current: CURRENT_ITEM,
    run: async ({ svc, params, body, expectedVersion, out }) => {
      await checklistItemOf(svc, params.ref, params.id);
      return out.checklistItem(
        await updateChecklistItem(svc, params.id, updateItemBody.toService(body), {
          expectedVersion,
        }),
      );
    },
  }),
  endpoint({
    method: "DELETE",
    path: "/tasks/{ref}/checklist/{id}",
    operationId: "removeChecklistItem",
    tag: "Checklist",
    summary: "Remove a checklist item",
    scope: "write",
    response: null,
    ifMatch: true,
    current: CURRENT_ITEM,
    run: async ({ svc, params, expectedVersion }) => {
      await checklistItemOf(svc, params.ref, params.id);
      await removeChecklistItem(svc, params.id, { expectedVersion });
    },
  }),
];
