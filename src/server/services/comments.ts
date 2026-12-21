import { asc, eq } from "drizzle-orm";

import { commentInput, type CommentInput } from "@/lib/schemas/comment";
import type { Actor } from "@/server/auth/actor";
import { comments } from "@/server/db/schema";

import { withTransaction, type ServiceContext } from "./context";
import { forbidden, notFound } from "./errors";
import { findTask } from "./tasks";
import { parseInput } from "./validation";
import { updateVersioned } from "./versioning";

export type Comment = typeof comments.$inferSelect;

/** A comment as the card shows it, with whether the current actor may edit it. */
export type CommentView = Comment & { mine: boolean };

/** Its author, the same actor (RF-09: João or the token that wrote it). */
const isAuthor = (actor: Actor, c: Pick<Comment, "actorType" | "actorId">) =>
  c.actorType === actor.type && c.actorId === actor.id;

async function requireCardOf(svc: ServiceContext, ref: string) {
  const task = await findTask(svc.db, ref);
  if (!task) throw notFound("task", ref);
  return task;
}

/** The card's comments, oldest first. */
export async function listComments(svc: ServiceContext, taskRef: string): Promise<CommentView[]> {
  const task = await requireCardOf(svc, taskRef);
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
    const task = await findTask(tx, taskRef);
    if (!task) throw notFound("task", taskRef);
    const [comment] = await tx
      .insert(comments)
      .values({
        taskId: task.id,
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
      projectId: task.projectId,
      taskId: task.id,
      diff: { body: bodyMd },
    });
    return comment;
  });
}

async function requireOwnComment(svc: ServiceContext, db: ServiceContext["db"], id: string) {
  const [comment] = await db.select().from(comments).where(eq(comments.id, id));
  if (!comment) throw notFound("comment", id);
  if (!isAuthor(svc.actor, comment)) throw forbidden("Only the comment's author can change it");
  return comment;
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
    const found = await requireOwnComment(svc, tx, id);
    // Same text: nothing to write, but the version is still checked.
    const values = found.bodyMd === bodyMd ? {} : { bodyMd, editedAt: new Date() };
    const { before, after, changed } = await updateVersioned(tx, comments, found.id, values, {
      entity: "comment",
      expectedVersion: options.expectedVersion,
    });
    if (!changed) return after;
    const card = await findTask(tx, after.taskId);
    await record({
      action: "comment.updated",
      entityType: "comment",
      entityId: after.id,
      projectId: card?.projectId ?? null,
      taskId: after.taskId,
      diff: { body: { from: before.bodyMd, to: after.bodyMd } },
    });
    return after;
  });
}

/** Deletes a comment: only its author may. `expectedVersion` (If-Match) → `version_conflict`. */
export async function deleteComment(
  svc: ServiceContext,
  id: string,
  options: { expectedVersion?: number } = {},
): Promise<void> {
  await withTransaction(svc, async ({ tx, record }) => {
    const found = await requireOwnComment(svc, tx, id);
    // No values: just locks the row and checks the version.
    const { before } = await updateVersioned(
      tx,
      comments,
      found.id,
      {},
      {
        entity: "comment",
        expectedVersion: options.expectedVersion,
      },
    );
    await tx.delete(comments).where(eq(comments.id, before.id));
    const card = await findTask(tx, before.taskId);
    await record({
      action: "comment.deleted",
      entityType: "comment",
      entityId: before.id,
      projectId: card?.projectId ?? null,
      taskId: before.taskId,
      diff: { body: before.bodyMd },
    });
  });
}
