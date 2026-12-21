import type { DbOrTx } from "@/server/db/client";
import { isDomainError } from "@/server/services/errors";
import { authenticateAgentToken } from "@/server/services/tokens";

import { userActor, type Actor } from "./actor";
import { bearerToken } from "./agent-token";

/**
 * Who is calling, from the request headers (PRD 5.4, 5.6):
 * - `Authorization: Bearer dz_…` → the token's agent Actor; an unknown, malformed or revoked token
 *   → null (401), never a fallback to the session cookie;
 * - otherwise → João's session, if any.
 * Kept apart from getActor() (which reads next/headers) so tests can call it with plain Headers.
 */
export async function actorFromHeaders(
  requestHeaders: Headers,
  deps: { db: () => DbOrTx; sessionUser: () => Promise<{ id: string; name: string } | null> },
): Promise<Actor | null> {
  const token = bearerToken(requestHeaders.get("authorization"));
  if (token === null) return null;
  if (token !== undefined) {
    try {
      return await authenticateAgentToken(deps.db(), token);
    } catch (error) {
      if (isDomainError(error) && error.code === "unauthorized") return null;
      throw error;
    }
  }
  const user = await deps.sessionUser();
  return user ? userActor(user) : null;
}
