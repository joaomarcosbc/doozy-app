"use client";

import { ListChecks, ScanSearch, Sparkles, Split } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import {
  suggestCriteriaAction,
  suggestGapsAction,
  suggestNextTaskAction,
  suggestSplitAction,
  type AiActionState,
} from "@/app/(app)/ai-actions";
import { Button } from "@/components/ui/button";

const ACTIONS = {
  next_task: { label: "Próxima tarefa (IA)", icon: Sparkles, run: suggestNextTaskAction },
  gaps: { label: "O que está faltando", icon: ScanSearch, run: suggestGapsAction },
  split: { label: "Quebrar em subtarefas", icon: Split, run: suggestSplitAction },
  criteria: { label: "Escrever critérios", icon: ListChecks, run: suggestCriteriaAction },
} as const;

/**
 * An AI action (T3.5): runs it, then says what it left and links to the project's suggestions.
 * Off, with the reason next to it, when it can't run (AI off, no key, cap reached, a card it
 * doesn't apply to). Nothing changes on the board until João accepts a suggestion.
 */
export function AiActionButton({
  action,
  targetId,
  projectKey,
  disabledReason,
}: {
  action: keyof typeof ACTIONS;
  /** The project's id (`next_task`, `gaps`) or the card's. */
  targetId: string;
  projectKey: string;
  /** PT-BR; set = the button is off. */
  disabledReason?: string | null;
}) {
  const { label, icon: Icon, run } = ACTIONS[action];
  const router = useRouter();
  const uid = useId();
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<AiActionState | null>(null);
  const off = !!disabledReason;

  return (
    <div className="grid gap-1 text-sm">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="justify-self-start"
        disabled={off || pending}
        aria-describedby={off ? `${uid}-why` : undefined}
        onClick={() =>
          startTransition(async () => {
            const next = await run(targetId, projectKey);
            setState(next);
            if (next.ok) router.refresh();
          })
        }
      >
        <Icon aria-hidden />
        {pending ? "Pedindo à IA…" : label}
      </Button>
      {off ? (
        <p id={`${uid}-why`} className="text-xs text-muted-foreground">
          {disabledReason}
        </p>
      ) : null}
      {state && !pending ? (
        <div
          role={state.ok ? "status" : "alert"}
          className={state.ok ? "text-xs" : "text-xs text-destructive"}
        >
          <p>{state.message}</p>
          {state.ok && state.items?.length ? (
            <ul className="mt-1 grid gap-1 text-muted-foreground">
              {state.items.map((s) => (
                <li key={s.id} className="line-clamp-3">
                  {s.rationale}
                </li>
              ))}
            </ul>
          ) : null}
          {state.href ? (
            <Link href={state.href} className="underline">
              Ver sugestões
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
