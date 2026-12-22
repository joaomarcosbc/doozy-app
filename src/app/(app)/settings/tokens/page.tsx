import type { Metadata } from "next";
import { Suspense } from "react";

import { CreateTokenForm } from "@/components/settings/create-token-form";
import { RevokeTokenButton } from "@/components/settings/revoke-token-button";
import { SCOPE_LABELS } from "@/components/settings/scope-labels";
import { requireUser } from "@/server/auth";
import { userActor } from "@/server/auth/actor";
import { getDb } from "@/server/db/client";
import { listAgentTokens } from "@/server/services/tokens";

import { revokeTokenAction } from "./actions";

export const metadata: Metadata = { title: "Tokens de agente" };

const dateTime = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Sao_Paulo",
});

export default function TokensPage() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-8 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Tokens de agente</h1>
        <p className="text-muted-foreground">
          Agentes (Claude Code, Orca…) usam a API e o MCP com{" "}
          <code className="font-mono text-sm">Authorization: Bearer dz_…</code>. O nome do token
          aparece como autor no histórico.
        </p>
      </div>

      <section className="flex flex-col gap-3" aria-labelledby="new-token">
        <h2 id="new-token" className="text-lg font-medium">
          Novo token
        </h2>
        <CreateTokenForm />
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="active-tokens">
        <h2 id="active-tokens" className="text-lg font-medium">
          Tokens ativos
        </h2>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Carregando…</p>}>
          <TokenList />
        </Suspense>
      </section>
    </main>
  );
}

/** The active tokens, streamed in: the page's shell renders (and navigates) without waiting. */
async function TokenList() {
  // requireUser reads the request first, so this is dynamic before the database is touched.
  const user = await requireUser();
  const tokens = await listAgentTokens({ db: getDb(), actor: userActor(user) });
  return tokens.length === 0 ? (
    <p className="text-sm text-muted-foreground">Nenhum token ativo.</p>
  ) : (
    // `relative` keeps the sr-only header inside the scroller (it would widen the page on phones).
    <div className="relative overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead className="bg-muted/40 text-left text-muted-foreground">
          <tr>
            <th className="px-3 py-2 font-medium">Nome</th>
            <th className="px-3 py-2 font-medium">Escopo</th>
            <th className="px-3 py-2 font-medium">Token</th>
            <th className="px-3 py-2 font-medium">Último uso</th>
            <th className="px-3 py-2 font-medium">Criado em</th>
            <th className="px-3 py-2">
              <span className="sr-only">Ações</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {tokens.map((token) => (
            <tr key={token.id} className="border-t">
              <td className="px-3 py-2 font-medium">{token.name}</td>
              <td className="px-3 py-2">{SCOPE_LABELS[token.scope]}</td>
              <td className="px-3 py-2 font-mono">…{token.last4}</td>
              <td className="px-3 py-2">
                {token.lastUsedAt ? dateTime.format(token.lastUsedAt) : "Nunca"}
              </td>
              <td className="px-3 py-2">{dateTime.format(token.createdAt)}</td>
              <td className="px-3 py-2 text-right">
                <RevokeTokenButton
                  name={token.name}
                  action={revokeTokenAction.bind(null, token.id)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
