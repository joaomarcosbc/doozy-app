"use client";

import Link from "next/link";
import { useActionState, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DEFAULT_BRAIN_PATHS, type BrainSource } from "@/lib/domain";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

export type ProjectLinkValues = {
  appRepo: string | null;
  brainSource: BrainSource | null;
  brainRepo: string | null;
  planPath: string | null;
  questionsPath: string | null;
  decisionsPath: string | null;
  brainLocalPath: string | null;
  automationEnabled: boolean;
};

const SELECT =
  "h-9 w-full min-w-0 rounded-lg border border-input bg-transparent px-2 text-sm dark:bg-input/30 aria-invalid:border-destructive";

/**
 * The project's repos and brain (T2.2, PRD 5.8). Repos come from the GitHub App's installations;
 * a saved repo the App no longer reads stays selectable, marked as such.
 */
export function ProjectLinkForm({
  action,
  initial,
  repos,
}: {
  action: (state: FormState, formData: FormData) => Promise<FormState>;
  initial: ProjectLinkValues;
  /** `owner/name` of every repo the App can read. */
  repos: string[];
}) {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!state.fieldErrors) return;
    formRef.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();
  }, [state]);

  // A project that was never linked starts with the brain pattern's paths; after that, an empty
  // path is a choice (not every brain has a questions file) and stays empty.
  const neverLinked =
    !initial.brainSource && !initial.planPath && !initial.questionsPath && !initial.decisionsPath;
  const start = (name: "planPath" | "questionsPath" | "decisionsPath") =>
    initial[name] ?? (neverLinked ? DEFAULT_BRAIN_PATHS[name] : "");
  const text = (name: keyof ProjectLinkValues, fallback: string) =>
    state.values?.[name] ?? fallback;

  const [source, setSource] = useState<string>(
    state.values?.brainSource ?? initial.brainSource ?? "",
  );
  const error = (name: string) => state.fieldErrors?.[name];
  const describedBy = (name: string, hint = false) =>
    error(name) ? `${id(name)}-error` : hint ? `${id(name)}-hint` : undefined;
  const submitted = state !== INITIAL_FORM_STATE;

  // GitHub names ignore case: a saved `acme/brain` is the installed `Acme/Brain`, and selecting
  // that spelling keeps it linked (the service stores GitHub's spelling).
  const installed = (saved: string | null) =>
    saved ? (repos.find((r) => r.toLowerCase() === saved.toLowerCase()) ?? null) : null;
  const savedRepo = (saved: string | null) => installed(saved) ?? saved ?? "";
  const repoOptions = (saved: string | null) => {
    const lost = saved && !installed(saved) ? [saved] : [];
    return [
      ...lost.map((repo) => (
        <option key={repo} value={repo}>
          {repo} (sem acesso da App)
        </option>
      )),
      ...repos.map((repo) => (
        <option key={repo} value={repo}>
          {repo}
        </option>
      )),
    ];
  };

  return (
    <form ref={formRef} action={formAction} className="grid max-w-xl gap-5" noValidate>
      {repos.length === 0 ? (
        <p className="rounded-lg border p-3 text-sm text-muted-foreground">
          A GitHub App ainda não lê nenhum repositório. Instale em{" "}
          <Link href="/settings/github" className="underline underline-offset-2">
            GitHub
          </Link>{" "}
          para escolher os repos daqui. Sem ela, o brain pode vir por envio (API ou CLI).
        </p>
      ) : null}

      <Field
        label="Repo do app"
        id={id("appRepo")}
        error={error("appRepo")}
        hint="Onde ficam o código, os PRs e o CI."
      >
        <select
          id={id("appRepo")}
          name="appRepo"
          defaultValue={text("appRepo", savedRepo(initial.appRepo))}
          className={SELECT}
          aria-invalid={!!error("appRepo")}
          aria-describedby={describedBy("appRepo", true)}
        >
          <option value="">Nenhum</option>
          {repoOptions(initial.appRepo)}
        </select>
      </Field>

      <Field label="Fonte do brain" id={id("brainSource")} error={error("brainSource")}>
        <select
          id={id("brainSource")}
          name="brainSource"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          className={SELECT}
          aria-invalid={!!error("brainSource")}
          aria-describedby={describedBy("brainSource")}
        >
          <option value="">Sem brain</option>
          <option value="github">GitHub (lido pela App, na branch padrão)</option>
          <option value="upload">Envio pela API ou CLI (doozy sync-brain)</option>
        </select>
      </Field>

      {source === "github" ? (
        <Field label="Repo do brain" id={id("brainRepo")} error={error("brainRepo")}>
          <select
            id={id("brainRepo")}
            name="brainRepo"
            defaultValue={text("brainRepo", savedRepo(initial.brainRepo))}
            className={SELECT}
            aria-invalid={!!error("brainRepo")}
            aria-describedby={describedBy("brainRepo")}
          >
            <option value="">Escolha…</option>
            {repoOptions(initial.brainRepo)}
          </select>
        </Field>
      ) : null}

      <fieldset className="grid gap-4">
        <legend className="mb-1 text-sm font-medium">Arquivos no brain</legend>
        <PathField
          name="planPath"
          label="Plano de implementação"
          id={id("planPath")}
          defaultValue={text("planPath", start("planPath"))}
          error={error("planPath")}
        />
        <PathField
          name="questionsPath"
          label="Perguntas"
          id={id("questionsPath")}
          defaultValue={text("questionsPath", start("questionsPath"))}
          error={error("questionsPath")}
          hint="Vazio se o brain não tem."
        />
        <PathField
          name="decisionsPath"
          label="Decisões"
          id={id("decisionsPath")}
          defaultValue={text("decisionsPath", start("decisionsPath"))}
          error={error("decisionsPath")}
          hint="Vazio se o brain não tem."
        />
      </fieldset>

      <Field
        label="Caminho local do brain"
        id={id("brainLocalPath")}
        error={error("brainLocalPath")}
        hint="Opcional. Na sua máquina, para a CLI e os prompts (ex.: ~/dev/projeto/brain)."
      >
        <Input
          id={id("brainLocalPath")}
          name="brainLocalPath"
          maxLength={500}
          spellCheck={false}
          autoComplete="off"
          className="font-mono"
          defaultValue={text("brainLocalPath", initial.brainLocalPath ?? "")}
          aria-invalid={!!error("brainLocalPath")}
          aria-describedby={describedBy("brainLocalPath", true)}
        />
      </Field>

      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          name="automationEnabled"
          className="mt-0.5"
          defaultChecked={
            state.values ? state.values.automationEnabled === "on" : initial.automationEnabled
          }
        />
        <span>
          Automação de PR
          <span className="block text-xs text-muted-foreground">
            PRs e CI do repo do app movem o cartão citado.
          </span>
        </span>
      </label>

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={pending}>
          {pending ? "Salvando…" : "Salvar vínculo"}
        </Button>
        <div role="status" aria-live="polite" className="text-sm text-muted-foreground">
          {submitted ? state.message : null}
        </div>
      </div>
    </form>
  );
}

function PathField({
  name,
  label,
  id,
  defaultValue,
  error,
  hint,
}: {
  name: string;
  label: string;
  id: string;
  defaultValue: string;
  error?: string;
  hint?: string;
}) {
  return (
    <Field label={label} id={id} error={error} hint={hint}>
      <Input
        id={id}
        name={name}
        maxLength={300}
        spellCheck={false}
        autoComplete="off"
        className="font-mono"
        defaultValue={defaultValue}
        aria-invalid={!!error}
        aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined}
      />
    </Field>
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
    <div className="grid min-w-0 content-start gap-1.5">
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
