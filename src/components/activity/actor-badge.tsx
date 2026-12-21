import { Bot, Cog, GitBranch, UserRound } from "lucide-react";

import type { ActorType } from "@/lib/domain";

const ICONS = { user: UserRound, agent: Bot, github: GitBranch, system: Cog } as const;
const KIND = { user: "", agent: "agente", github: "GitHub", system: "sistema" } as const;

/** Who did it: João, an agent (its own icon, RF-15), GitHub or the system. */
export function ActorBadge({ type, name }: { type: ActorType; name: string }) {
  const Icon = ICONS[type];
  return (
    <span className="inline-flex items-center gap-1 font-medium" data-actor={type}>
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      {name}
      {KIND[type] && type !== "github" ? (
        <span className="text-xs font-normal text-muted-foreground">({KIND[type]})</span>
      ) : null}
    </span>
  );
}
