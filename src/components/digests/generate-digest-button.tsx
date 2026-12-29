"use client";

import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { generateDigestAction } from "@/app/(app)/digest-actions";
import { Button } from "@/components/ui/button";
import type { FormState } from "@/lib/form-state";

/**
 * "Gerar agora" (T3.3): makes the previous week's digest again (one model call) and replaces the
 * one on screen. Off, with the reason next to it, when the AI can't run.
 */
export function GenerateDigestButton({
  project,
  label,
  disabledReason,
}: {
  /** The project's key, or null for the general digest. */
  project: string | null;
  label: string;
  disabledReason?: string | null;
}) {
  const router = useRouter();
  const uid = useId();
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<FormState | null>(null);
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
            const next = await generateDigestAction(project);
            setState(next);
            router.refresh();
          })
        }
      >
        <RefreshCw aria-hidden />
        {pending ? "Gerando…" : label}
      </Button>
      {off ? (
        <p id={`${uid}-why`} className="text-xs text-muted-foreground">
          {disabledReason}
        </p>
      ) : null}
      {state && !pending ? (
        <p
          role={state.ok ? "status" : "alert"}
          className={state.ok ? "text-xs" : "text-xs text-destructive"}
        >
          {state.message}
        </p>
      ) : null}
    </div>
  );
}
