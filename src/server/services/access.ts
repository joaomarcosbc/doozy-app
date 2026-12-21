import type { Actor } from "@/server/auth/actor";

import { forbidden } from "./errors";

/**
 * Scope checks (PRD 5.4). Services call these before doing anything. withTransaction already calls
 * requireWrite, so every write is covered even when a service doesn't call it itself.
 */

type HasActor = { actor: Actor };

/** Writes need João, an internal actor or a `write` token; a `read` token gets `forbidden`. */
export function requireWrite({ actor }: HasActor): void {
  if (actor.type === "agent" && actor.scope !== "write") {
    throw forbidden("This token is read-only (scope: read)");
  }
}

/**
 * Only João's own session: managing tokens, deleting a project. No token can do these, whatever
 * its scope, and neither can internal actors.
 */
export function requireUserActor({ actor }: HasActor): void {
  if (actor.type !== "user") throw forbidden("Only the signed-in user can do this");
}
