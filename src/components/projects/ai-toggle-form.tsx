"use client";

import { useActionState, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

/** "Permitir análise por IA externa" (RF-40, ADR-0004), off by default. */
export function AiToggleForm({
  enabled,
  action,
}: {
  enabled: boolean;
  action: (state: FormState, formData: FormData) => Promise<FormState>;
}) {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  const id = useId();
  // Controlled: the form resets after the action, and its message must stay.
  const [checked, setChecked] = useState(enabled);
  return (
    <form action={formAction} className="grid gap-3">
      <div className="flex items-start gap-2">
        <input
          id={id}
          type="checkbox"
          name="aiEnabled"
          checked={checked}
          onChange={(e) => setChecked(e.target.checked)}
          aria-describedby={`${id}-hint`}
          className="mt-1"
        />
        <div className="grid gap-1">
          <label htmlFor={id} className="text-sm font-medium">
            Permitir análise por IA externa
          </label>
          <p id={`${id}-hint`} className="text-sm text-muted-foreground">
            Quando ligado, o plano, as perguntas e as decisões do brain e os metadados do GitHub
            (títulos e estados de PRs, commits e deploys) podem ir para a API da Anthropic. Projetos
            de cliente devem ficar desligados.
          </p>
        </div>
      </div>
      <div>
        <Button type="submit" variant="outline" size="sm" disabled={pending}>
          {pending ? "Salvando…" : "Salvar opção de IA"}
        </Button>
      </div>
      <p
        role="status"
        aria-live="polite"
        className={`text-sm ${state.ok === false || state.conflict ? "text-destructive" : "text-muted-foreground"}`}
      >
        {state.message}
      </p>
    </form>
  );
}
