import type { ActorType } from "@/lib/domain";

/**
 * Who is doing something (PRD §3). Every service receives one and records it in `activity`.
 * - `user`: João, `id` = users.id
 * - `agent`: an agent token (T1.9), `id` = agent_tokens.id, `name` = token name
 * - `github`: GitHub App webhooks (phase 2)
 * - `system`: internal jobs (imports, scheduled digests, accepted AI suggestions)
 */
export type Actor = { type: ActorType; id: string; name: string };

export const SYSTEM_ACTOR: Actor = { type: "system", id: "system", name: "Doozy" };
export const GITHUB_ACTOR: Actor = { type: "github", id: "github", name: "GitHub" };

export function userActor(user: { id: string; name: string }): Actor {
  return { type: "user", id: user.id, name: user.name };
}

/** How the actor is shown in history: `user`, `agent:<token name>`, `github`, `system`. */
export function actorLabel(actor: Actor): string {
  return actor.type === "agent" ? `agent:${actor.name}` : actor.type;
}
