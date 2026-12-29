"use client";

import { Play } from "lucide-react";
import { useActionState } from "react";

import { Button } from "@/components/ui/button";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

/** "Rodar agora" on the health panel (T3.2). */
export function RunHealthButton({ action }: { action: () => Promise<FormState> }) {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  return (
    <form action={formAction} className="grid gap-2">
      <div>
        <Button type="submit" variant="outline" size="sm" disabled={pending}>
          <Play aria-hidden className={pending ? "animate-pulse" : undefined} />
          {pending ? "Verificando…" : "Rodar agora"}
        </Button>
      </div>
      <p
        role="status"
        aria-live="polite"
        className={`text-sm ${state.ok === false ? "text-destructive" : "text-muted-foreground"}`}
      >
        {state.message}
      </p>
    </form>
  );
}
