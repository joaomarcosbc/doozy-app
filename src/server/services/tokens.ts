import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import { createAgentTokenInput, type CreateAgentTokenInput } from "@/lib/schemas/token";
import { agentActor, type Actor } from "@/server/auth/actor";
import { generateAgentToken, hashAgentToken, isAgentTokenFormat } from "@/server/auth/agent-token";
import type { DbOrTx } from "@/server/db/client";
import { agentTokens } from "@/server/db/schema";

import { requireUserActor } from "./access";
import { withTransaction, type ServiceContext } from "./context";
import { notFound, unauthorized } from "./errors";
import { parseInput } from "./validation";

/** Agent tokens (PRD 5.4). Managed only from João's session; agents authenticate with them. */

/** What leaves the service: never the hash. */
export type AgentToken = Omit<typeof agentTokens.$inferSelect, "tokenHash">;

const PUBLIC_COLUMNS = {
  id: agentTokens.id,
  name: agentTokens.name,
  scope: agentTokens.scope,
  last4: agentTokens.last4,
  lastUsedAt: agentTokens.lastUsedAt,
  revokedAt: agentTokens.revokedAt,
  createdAt: agentTokens.createdAt,
};

/** `last_used_at` is written at most once per minute per token (mirrored in the SQL below). */
export const LAST_USED_RESOLUTION_MS = 60_000;

/**
 * Creates a token. The plaintext `value` is returned this once and never stored: the table keeps
 * its SHA-256 and last 4 characters.
 */
export async function createAgentToken(
  svc: ServiceContext,
  input: CreateAgentTokenInput,
): Promise<{ token: AgentToken; value: string }> {
  requireUserActor(svc);
  const data = parseInput(createAgentTokenInput, input);
  const { value, hash, last4 } = generateAgentToken();
  const token = await withTransaction(svc, async ({ tx, record }) => {
    const [row] = await tx
      .insert(agentTokens)
      .values({ name: data.name, scope: data.scope, tokenHash: hash, last4 })
      .returning(PUBLIC_COLUMNS);
    await record({
      action: "token.created",
      entityType: "agent_token",
      entityId: row.id,
      diff: { name: row.name, scope: row.scope },
    });
    return row;
  });
  return { token, value };
}

/** Active tokens, newest first. */
export async function listAgentTokens(svc: ServiceContext): Promise<AgentToken[]> {
  requireUserActor(svc);
  return svc.db
    .select(PUBLIC_COLUMNS)
    .from(agentTokens)
    .where(isNull(agentTokens.revokedAt))
    .orderBy(desc(agentTokens.createdAt), desc(agentTokens.id));
}

/** Revokes a token. Takes effect on the next request: every request looks the token up again. */
export async function revokeAgentToken(svc: ServiceContext, id: string): Promise<AgentToken> {
  requireUserActor(svc);
  if (!z.uuid().safeParse(id).success) throw notFound("agent_token", id);
  return withTransaction(svc, async ({ tx, record }) => {
    const [found] = await tx
      .select(PUBLIC_COLUMNS)
      .from(agentTokens)
      .where(eq(agentTokens.id, id))
      .for("update");
    if (!found) throw notFound("agent_token", id);
    if (found.revokedAt) return found; // already revoked: nothing changes, nothing to record
    const [row] = await tx
      .update(agentTokens)
      .set({ revokedAt: sql`now()` })
      .where(eq(agentTokens.id, id))
      .returning(PUBLIC_COLUMNS);
    await record({
      action: "token.revoked",
      entityType: "agent_token",
      entityId: row.id,
      diff: { name: row.name, scope: row.scope },
    });
    return row;
  });
}

/**
 * Resolves a `dz_…` value to its agent Actor, or throws `unauthorized` (unknown, malformed or
 * revoked token). Called by getActor() on every request with `Authorization: Bearer`, before any
 * service runs, so it takes a database rather than a ServiceContext. Bookkeeping only: touching
 * `last_used_at` isn't a change João made, so it records no activity.
 */
export async function authenticateAgentToken(db: DbOrTx, value: string): Promise<Actor> {
  if (!isAgentTokenFormat(value)) throw unauthorized("Invalid token");
  const [row] = await db
    .select({ ...PUBLIC_COLUMNS })
    .from(agentTokens)
    .where(eq(agentTokens.tokenHash, hashAgentToken(value)));
  if (!row || row.revokedAt) throw unauthorized("Invalid or revoked token");

  const stale = !row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() >= LAST_USED_RESOLUTION_MS;
  if (stale) {
    // The WHERE clause re-checks against the database clock, so concurrent requests from the same
    // token write at most once per minute.
    await db
      .update(agentTokens)
      .set({ lastUsedAt: sql`now()` })
      .where(
        and(
          eq(agentTokens.id, row.id),
          isNull(agentTokens.revokedAt),
          or(
            isNull(agentTokens.lastUsedAt),
            lt(agentTokens.lastUsedAt, sql`now() - interval '1 minute'`),
          ),
        ),
      );
  }
  return agentActor(row);
}
