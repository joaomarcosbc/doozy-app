"use client";

import { RefreshCw } from "lucide-react";
import { useActionState } from "react";

import { Button } from "@/components/ui/button";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

/** "Sincronizar" on the repo panel (T2.9): reads the app repo's activity from GitHub now. */
export function SyncRepoButton({ action }: { action: () => Promise<FormState> }) {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  return (
    <form action={formAction} className="grid gap-2">
      <div>
        <Button type="submit" variant="outline" size="sm" disabled={pending}>
          <RefreshCw aria-hidden className={pending ? "animate-spin" : undefined} />
          {pending ? "Sincronizando…" : "Sincronizar"}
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
