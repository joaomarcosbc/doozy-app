import type { Database, DbOrTx, Tx } from "@/server/db/client";
import { activity } from "@/server/db/schema";
import type { Actor } from "@/server/auth/actor";

import { requireWrite } from "./access";

/**
 * What every service call needs: a database (or an open transaction) and who is acting.
 * Built once per request. Inside withTransaction, `ctx.svc` carries the transaction, so a service
 * can call another service and both commit or roll back together.
 * `suggestionId`: the change applies an accepted suggestion (T3.1, RF-41); every activity entry
 * written under this context cites it.
 */
export type ServiceContext = { db: DbOrTx; actor: Actor; suggestionId?: string };

export type ActivityEntry = {
  /** Dotted verb, e.g. `project.created`, `task.moved`. */
  action: string;
  entityType: string;
  entityId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  /** Before → after, e.g. `{ title: { from: "a", to: "b" } }`, or a snapshot for creations. */
  diff?: Record<string, unknown> | null;
  /** The suggestion this entry is about; defaults to the context's. */
  suggestionId?: string | null;
};

/** Handed to the function run by withTransaction. */
export type TxContext = {
  tx: Tx;
  actor: Actor;
  /** The same context bound to this transaction: pass it to other services. */
  svc: ServiceContext;
  /** Records an activity entry inside the same transaction as the change. */
  record: (entry: ActivityEntry) => Promise<void>;
};

/**
 * Runs `fn` in one transaction. Changes and their activity entries commit together; if anything
 * throws, nothing is kept (RF-15, project-context "Uma camada de serviços").
 * Called with a context that already holds a transaction, it opens a savepoint inside it instead
 * of a second connection, so nested service calls share one transaction.
 * Every transaction is a write, so a `read` token is refused here (`forbidden`) before anything
 * runs (PRD 5.4). Reads don't open transactions.
 */
export async function withTransaction<T>(
  { db, actor, suggestionId }: ServiceContext,
  fn: (ctx: TxContext) => Promise<T>,
): Promise<T> {
  requireWrite({ actor });
  // Database and Tx both expose transaction(); on a Tx, Drizzle opens a savepoint.
  return (db as Database).transaction(async (tx) => {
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
        suggestionId: entry.suggestionId ?? suggestionId ?? null,
      });
    };
    return fn({ tx, actor, record, svc: { db: tx, actor, suggestionId } });
  });
}
