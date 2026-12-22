"use client";

import { Download } from "lucide-react";
import { useActionState } from "react";

import { Button } from "@/components/ui/button";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

/** "Importar plano" / "Reimportar" for a GitHub brain (T2.4). */
export function ImportPlanButton({
  label,
  action,
}: {
  label: string;
  action: () => Promise<FormState>;
}) {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  return (
    <form action={formAction} className="grid gap-2">
      <div>
        <Button type="submit" variant="outline" disabled={pending}>
          <Download aria-hidden />
          {pending ? "Importando…" : label}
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
