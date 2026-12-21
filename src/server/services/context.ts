import type { Database, Tx } from "@/server/db/client";
import { activity } from "@/server/db/schema";
import type { Actor } from "@/server/auth/actor";

/** What every service call needs: a database and who is acting. Built once per request. */
export type ServiceContext = { db: Database; actor: Actor };

export type ActivityEntry = {
  /** Dotted verb, e.g. `project.created`, `task.moved`. */
  action: string;
  entityType: string;
  entityId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  /** Before → after, e.g. `{ title: { from: "a", to: "b" } }`, or a snapshot for creations. */
  diff?: Record<string, unknown> | null;
};

/** Handed to the function run by withTransaction. */
export type TxContext = {
  tx: Tx;
  actor: Actor;
  /** Records an activity entry inside the same transaction as the change. */
  record: (entry: ActivityEntry) => Promise<void>;
};

/**
 * Runs `fn` in one transaction. Changes and their activity entries commit together; if anything
 * throws, nothing is kept (RF-15, project-context "Uma camada de serviços").
 */
export async function withTransaction<T>(
  { db, actor }: ServiceContext,
  fn: (ctx: TxContext) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const record = async (entry: ActivityEntry) => {
      await tx.insert(activity).values({
        actorType: actor.type,
        actorId: actor.id,
        actorName: actor.name,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId ?? null,
        projectId: entry.projectId ?? null,
        taskId: entry.taskId ?? null,
        diff: entry.diff ?? null,
      });
    };
    return fn({ tx, actor, record });
  });
}
