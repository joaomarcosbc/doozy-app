import { and, asc, eq } from "drizzle-orm";

import { commentInput, type CommentInput } from "@/lib/schemas/comment";
import type { Actor } from "@/server/auth/actor";
import type { Tx } from "@/server/db/client";
import { activity, comments, tasks } from "@/server/db/schema";

import { withTransaction, type ServiceContext } from "./context";
import { clipText } from "./diff";
import { forbidden, notFound } from "./errors";
import { findTask } from "./tasks";
import { parseInput } from "./validation";
import { updateVersioned } from "./versioning";

export type Comment = typeof comments.$inferSelect;

/** A comment as the card shows it, with whether the current actor may edit it. */
export type CommentView = Comment & { mine: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Its author, the same actor (RF-09: João or the token that wrote it). */
const isAuthor = (actor: Actor, c: Pick<Comment, "actorType" | "actorId">) =>
  c.actorType === actor.type && c.actorId === actor.id;

/**
 * The card, locked against deletion (KEY SHARE: edits to the card still go through). Lock order
 * as in every card write: card first, then what hangs from it, the same order deleteTask takes
 * (card, then its comments by cascade), so the two can't deadlock. `projectId` is read here, as
 * it is once triage can no longer move the card.
 */
async function lockCard(tx: Tx, taskId: string, ref: string = taskId) {
  const [card] = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for("key share");
  if (!card) throw notFound("task", ref);
  return card;
}

/** The card's comments, oldest first. */
export async function listComments(svc: ServiceContext, taskRef: string): Promise<CommentView[]> {
  const task = await findTask(svc.db, taskRef);
  if (!task) throw notFound("task", taskRef);
  const rows = await svc.db
    .select()
    .from(comments)
    .where(eq(comments.taskId, task.id))
    .orderBy(asc(comments.createdAt), asc(comments.id));
  return rows.map((c) => ({ ...c, mine: isAuthor(svc.actor, c) }));
}

/** Comments on a card (RF-09), in Markdown, written by João or an agent. */
export async function addComment(
  svc: ServiceContext,
  taskRef: string,
  input: CommentInput,
): Promise<Comment> {
  const { bodyMd } = parseInput(commentInput, input);
  return withTransaction(svc, async ({ tx, actor, record }) => {
    const found = await findTask(tx, taskRef);
    if (!found) throw notFound("task", taskRef);
    const card = await lockCard(tx, found.id, taskRef);
    const [comment] = await tx
      .insert(comments)
      .values({
        taskId: card.id,
        bodyMd,
        actorType: actor.type,
        actorId: actor.id,
        actorName: actor.name,
      })
      .returning();
    await record({
      action: "comment.added",
      entityType: "comment",
      entityId: comment.id,
      projectId: card.projectId,
      taskId: card.id,
      diff: { body: clipText(bodyMd) },
    });
    return comment;
  });
}

/** The author's own comment, with its card locked first (see lockCard), then the comment. */
async function lockOwnComment(svc: ServiceContext, tx: Tx, id: string) {
  if (!UUID.test(id)) throw notFound("comment", id);
  const [peek] = await tx
    .select({ taskId: comments.taskId })
    .from(comments)
    .where(eq(comments.id, id));
  if (!peek) throw notFound("comment", id);
  const card = await lockCard(tx, peek.taskId);
  const [comment] = await tx.select().from(comments).where(eq(comments.id, id)).for("update");
  if (!comment) throw notFound("comment", id);
  if (!isAuthor(svc.actor, comment)) throw forbidden("Only the comment's author can change it");
  return { comment, card };
}

/** Edits a comment: only its author may (RF-09). `expectedVersion` (If-Match) → `version_conflict`. */
export async function updateComment(
  svc: ServiceContext,
  id: string,
  input: CommentInput,
  options: { expectedVersion?: number } = {},
): Promise<Comment> {
  const { bodyMd } = parseInput(commentInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const { comment, card } = await lockOwnComment(svc, tx, id);
    // Same text: nothing to write, but the version is still checked.
    const values = comment.bodyMd === bodyMd ? {} : { bodyMd, editedAt: new Date() };
    const { before, after, changed } = await updateVersioned(tx, comments, comment.id, values, {
      entity: "comment",
      expectedVersion: options.expectedVersion,
    });
    if (!changed) return after;
    await record({
      action: "comment.updated",
      entityType: "comment",
      entityId: after.id,
      projectId: card.projectId,
      taskId: card.id,
      diff: { body: { from: clipText(before.bodyMd), to: clipText(after.bodyMd) } },
    });
    return after;
  });
}

/**
 * Deletes a comment: only its author may. Its text also leaves the history (the entries stay,
 * saying what happened, not what it said). `expectedVersion` (If-Match) → `version_conflict`.
 */
export async function deleteComment(
  svc: ServiceContext,
  id: string,
  options: { expectedVersion?: number } = {},
): Promise<void> {
  await withTransaction(svc, async ({ tx, record }) => {
    const { comment, card } = await lockOwnComment(svc, tx, id);
    // No values: only checks the version (the row is already locked).
    await updateVersioned(
      tx,
      comments,
      comment.id,
      {},
      {
        entity: "comment",
        expectedVersion: options.expectedVersion,
      },
    );
    await tx.delete(comments).where(eq(comments.id, comment.id));
    await tx
      .update(activity)
      .set({ diff: null })
      .where(and(eq(activity.entityType, "comment"), eq(activity.entityId, comment.id)));
    await record({
      action: "comment.deleted",
      entityType: "comment",
      entityId: comment.id,
      projectId: card.projectId,
      taskId: card.id,
    });
  });
}
