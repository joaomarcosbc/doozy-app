"use client";

import { useActionState, useId } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

/** Where the permission the App needs to write is explained (the repo is public). */
export const BRAIN_PERMISSION_DOC =
  "https://github.com/joaomarcosbc/doozy-app/blob/main/docs/github-app.md#create-a-brain-optional-write-permission";

const SELECT =
  "h-9 w-full min-w-0 rounded-lg border border-input bg-transparent px-2 text-sm dark:bg-input/30 aria-invalid:border-destructive";

/**
 * "Criar brain" (T3.7): picks an empty repo the App reads and opens the brain skeleton's PR there.
 * Shown only on a project without a brain.
 */
export function CreateBrainForm({
  action,
  repos,
}: {
  action: (state: FormState, formData: FormData) => Promise<FormState>;
  /** `owner/name` of the repos the App reads, minus the project's app repo. */
  repos: string[];
}) {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  const id = useId();
  const error = state.fieldErrors?.repo;
  return (
    <form action={formAction} className="grid max-w-xl gap-3" noValidate>
      <div className="grid min-w-0 gap-1.5">
        <Label htmlFor={`${id}-repo`}>Repo vazio para o brain</Label>
        <select
          id={`${id}-repo`}
          name="repo"
          required
          defaultValue={state.values?.repo ?? ""}
          className={SELECT}
          aria-invalid={!!error}
          aria-describedby={`${id}-hint`}
        >
          <option value="">Escolha…</option>
          {repos.map((repo) => (
            <option key={repo} value={repo}>
              {repo}
            </option>
          ))}
        </select>
        <p
          id={`${id}-hint`}
          className={`text-xs ${error ? "text-destructive" : "text-muted-foreground"}`}
        >
          {error ??
            "Um repo sem brain (vazio, ou só com README e LICENSE). O Doozy abre um PR com README, AGENTS.md, decisões, ADR-0001, perguntas, glossário e um plano com a primeira tarefa, e vincula o projeto a ele."}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="outline" disabled={pending}>
          {pending ? "Criando…" : "Criar brain"}
        </Button>
      </div>
      <p
        role="status"
        aria-live="polite"
        className={`text-sm break-words ${state.ok === false ? "text-destructive" : "text-muted-foreground"}`}
      >
        {state.fieldErrors ? null : state.message}
      </p>
      <p className="text-xs text-muted-foreground">
        A GitHub App precisa de escrita em Contents e Pull requests (o Doozy só escreve no repo
        escolhido):{" "}
        <a
          href={BRAIN_PERMISSION_DOC}
          className="underline underline-offset-2"
          target="_blank"
          rel="noreferrer"
        >
          passo a passo
        </a>
        .
      </p>
    </form>
  );
}
