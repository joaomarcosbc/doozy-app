"use client";

import { useActionState, useEffect, useId, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

export type ProjectFormValues = {
  key: string;
  name: string;
  color: string | null;
  icon: string | null;
  description: string | null;
};

const DEFAULT_COLOR = "#6366f1";

/** Create and edit share one form; the action decides which service runs. */
export function ProjectForm({
  action,
  initial,
  submitLabel,
  notice,
}: {
  action: (state: FormState, formData: FormData) => Promise<FormState>;
  initial?: ProjectFormValues;
  submitLabel: string;
  /** Shown until the next submission (e.g. "Alterações salvas." after a redirect). */
  notice?: string;
}) {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  // Unique per form: Next keeps visited pages mounted (hidden), so a fixed id like "key" would
  // exist twice and a label could point at the hidden page's input.
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const formRef = useRef<HTMLFormElement>(null);
  // After a failed submission, take focus to the first invalid field.
  useEffect(() => {
    if (!state.fieldErrors) return;
    formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
  }, [state]);
  const submitted = state !== INITIAL_FORM_STATE;
  // After an error React resets the form; show what was submitted instead of the original values.
  const value = (name: keyof ProjectFormValues) =>
    state.values?.[name] ?? initial?.[name] ?? undefined;
  const error = (name: string) => state.fieldErrors?.[name];
  const describedBy = (name: string) => (error(name) ? `${id(name)}-error` : undefined);

  return (
    <form ref={formRef} action={formAction} className="grid max-w-xl gap-5" noValidate>
      <div className="grid grid-cols-[1fr_8rem] gap-4">
        <Field label="Nome" id={id("name")} error={error("name")}>
          <Input
            id={id("name")}
            name="name"
            required
            maxLength={80}
            defaultValue={value("name")}
            aria-invalid={!!error("name")}
            aria-describedby={describedBy("name")}
          />
        </Field>
        <Field label="Chave" id={id("key")} error={error("key")} hint="2 a 6 letras">
          <Input
            id={id("key")}
            name="key"
            required
            minLength={2}
            maxLength={6}
            pattern="[A-Za-z]{2,6}"
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            className="font-mono uppercase"
            defaultValue={value("key")}
            aria-invalid={!!error("key")}
            aria-describedby={describedBy("key") ?? `${id("key")}-hint`}
          />
        </Field>
      </div>
      <div className="grid grid-cols-[8rem_8rem] gap-4">
        <Field label="Ícone" id={id("icon")} error={error("icon")} hint="Um emoji">
          <Input
            id={id("icon")}
            name="icon"
            maxLength={16}
            defaultValue={value("icon")}
            aria-invalid={!!error("icon")}
            aria-describedby={describedBy("icon") ?? `${id("icon")}-hint`}
          />
        </Field>
        <Field label="Cor" id={id("color")} error={error("color")}>
          <Input
            id={id("color")}
            name="color"
            type="color"
            className="h-9 p-1"
            defaultValue={value("color") ?? DEFAULT_COLOR}
            aria-invalid={!!error("color")}
            aria-describedby={describedBy("color")}
          />
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              name="noColor"
              defaultChecked={
                state.values ? state.values.noColor === "on" : !!initial && !initial.color
              }
            />
            Sem cor
          </label>
        </Field>
      </div>
      <Field label="Descrição" id={id("description")} error={error("description")}>
        <Textarea
          id={id("description")}
          name="description"
          rows={4}
          maxLength={5000}
          defaultValue={value("description")}
          aria-invalid={!!error("description")}
          aria-describedby={describedBy("description")}
        />
      </Field>
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={pending}>
          {pending ? "Salvando…" : submitLabel}
        </Button>
        <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
          {submitted ? state.message : notice}
        </p>
      </div>
    </form>
  );
}

function Field({
  label,
  id,
  error,
  hint,
  children,
}: {
  label: string;
  id: string;
  error?: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="text-sm text-destructive">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
