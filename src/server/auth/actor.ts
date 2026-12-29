import type { ActorType, TokenScope } from "@/lib/domain";

/**
 * Who is doing something (PRD §3). Every service receives one and records it in `activity`.
 * - `user`: João, `id` = users.id
 * - `agent`: an agent token (T1.9), `id` = agent_tokens.id, `name` = token name, `scope` = the
 *   token's scope (checked by requireWrite in the service layer)
 * - `github`: GitHub App webhooks (phase 2)
 * - `system`: internal jobs (imports, scheduled digests, accepted AI suggestions)
 */
export type Actor =
  | { type: "agent"; id: string; name: string; scope: TokenScope }
  | { type: Exclude<ActorType, "agent">; id: string; name: string };

export const SYSTEM_ACTOR: Actor = { type: "system", id: "system", name: "Doozy" };
/** The criteria reviewer (T3.6): signs its comments on cards and its AI calls. */
export const REVIEWER_ACTOR: Actor = {
  type: "system",
  id: "reviewer",
  name: "Revisor de critérios",
};
export const GITHUB_ACTOR: Actor = { type: "github", id: "github", name: "GitHub" };

export function userActor(user: { id: string; name: string }): Actor {
  return { type: "user", id: user.id, name: user.name };
}

export function agentActor(token: { id: string; name: string; scope: TokenScope }): Actor {
  return { type: "agent", id: token.id, name: token.name, scope: token.scope };
}

/** How the actor is shown in history: `user`, `agent:<token name>`, `github`, `system`. */
export function actorLabel(actor: Actor): string {
  return actor.type === "agent" ? `agent:${actor.name}` : actor.type;
}
