"use client";

import { useActionState, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

const AI_TEXT = {
  name: "aiEnabled",
  label: "Permitir análise por IA externa",
  hint: "Quando ligado, o plano, as perguntas e as decisões do brain e os metadados do GitHub (títulos e estados de PRs, commits e deploys) podem ir para a API da Anthropic. Os critérios dos cartões e o diff dos PRs do repo do app vão na revisão de critérios. Projetos de cliente devem ficar desligados.",
  submit: "Salvar opção de IA",
};

/**
 * "Permitir análise por IA externa" (RF-40, ADR-0004), off by default; with `text`, another of the
 * project's on/off options (the reviewer's "comentar no PR", T3.6).
 */
export function AiToggleForm({
  enabled,
  action,
  text = AI_TEXT,
}: {
  enabled: boolean;
  action: (state: FormState, formData: FormData) => Promise<FormState>;
  text?: { name: string; label: string; hint: string; submit: string };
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
          name={text.name}
          checked={checked}
          onChange={(e) => setChecked(e.target.checked)}
          aria-describedby={`${id}-hint`}
          className="mt-1"
        />
        <div className="grid gap-1">
          <label htmlFor={id} className="text-sm font-medium">
            {text.label}
          </label>
          <p id={`${id}-hint`} className="text-sm text-muted-foreground">
            {text.hint}
          </p>
        </div>
      </div>
      <div>
        <Button type="submit" variant="outline" size="sm" disabled={pending}>
          {pending ? "Salvando…" : text.submit}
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
