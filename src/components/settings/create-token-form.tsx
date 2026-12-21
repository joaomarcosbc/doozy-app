"use client";

import { Check, Copy } from "lucide-react";
import { useActionState, useState } from "react";

import { createTokenAction, type CreateTokenState } from "@/app/(app)/settings/tokens/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import { SCOPE_LABELS } from "./scope-labels";

const IDLE: CreateTokenState = { status: "idle" };

export function CreateTokenForm() {
  const [state, formAction, pending] = useActionState(createTokenAction, IDLE);
  const fields = state.status === "error" ? state.fields : {};

  return (
    <div className="flex flex-col gap-4">
      <form action={formAction} className="flex flex-col gap-4" aria-label="Novo token">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="token-name">Nome</Label>
          <Input
            id="token-name"
            name="name"
            required
            maxLength={80}
            placeholder="Claude Code — notebook"
            aria-invalid={fields.name ? true : undefined}
            aria-describedby={fields.name ? "token-name-error" : undefined}
          />
          {fields.name ? (
            <p id="token-name-error" className="text-sm text-destructive">
              {fields.name}
            </p>
          ) : null}
        </div>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1.5 text-sm font-medium">Escopo</legend>
          {(["read", "write"] as const).map((scope) => (
            <label key={scope} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="scope"
                value={scope}
                defaultChecked={scope === "read"}
                className="accent-primary"
              />
              {SCOPE_LABELS[scope]}
            </label>
          ))}
          {fields.scope ? <p className="text-sm text-destructive">{fields.scope}</p> : null}
        </fieldset>
        <div>
          <Button type="submit" disabled={pending}>
            {pending ? "Criando…" : "Criar token"}
          </Button>
        </div>
      </form>
      {state.status === "created" ? (
        <NewTokenValue key={state.value} name={state.name} value={state.value} />
      ) : null}
    </div>
  );
}

function NewTokenValue({ name, value }: { name: string; value: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false); // clipboard blocked: the value stays selectable on screen
    }
  }

  return (
    <div role="status" className="flex flex-col gap-2 rounded-lg border bg-muted/40 p-4">
      <p className="text-sm font-medium">Token “{name}” criado</p>
      <p className="text-sm text-muted-foreground">
        Copie agora: este valor não aparece de novo. O Doozy não guarda o token, só um hash.
      </p>
      <div className="flex items-center gap-2">
        <code
          data-testid="new-token-value"
          className="min-w-0 flex-1 overflow-x-auto rounded-md border bg-background px-2 py-1.5 font-mono text-sm select-all"
        >
          {value}
        </code>
        <Button type="button" variant="outline" size="sm" onClick={copy}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? "Copiado" : "Copiar"}
        </Button>
      </div>
    </div>
  );
}
