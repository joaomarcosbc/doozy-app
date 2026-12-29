import { ExternalLink, Lock } from "lucide-react";
import type { Metadata } from "next";
import { Suspense } from "react";

import { SyncGitHubButton } from "@/components/settings/sync-github-button";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { requireUser } from "@/server/auth";
import { userActor } from "@/server/auth/actor";
import { getDb } from "@/server/db/client";
import { githubAppCredentials, githubAppSlug, githubInstallUrl } from "@/server/github/config";
import { listGitHubInstallations } from "@/server/services/github";

export const metadata: Metadata = { title: "GitHub" };

export default function GitHubSettingsPage() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-8 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">GitHub</h1>
        <p className="text-muted-foreground">
          A GitHub App do Doozy lê os repositórios em que está instalada: os brains (planos,
          perguntas, decisões) e os repos de código (PRs e CI). A única escrita é opcional: “Criar
          brain”, nas configurações de um projeto sem brain, abre um PR com o esqueleto num repo
          vazio, e só se você der à App a permissão de escrita.
        </p>
      </div>
      <Suspense fallback={<p className="text-sm text-muted-foreground">Carregando…</p>}>
        <Installations />
      </Suspense>
    </main>
  );
}

const SELECTION: Record<string, string> = {
  all: "Todos os repositórios",
  selected: "Repositórios escolhidos",
};

async function Installations() {
  // requireUser reads the request first, so this is dynamic before the database is touched.
  const user = await requireUser();
  const installations = await listGitHubInstallations({ db: getDb(), actor: userActor(user) });
  const slug = githubAppSlug();
  const canSync = githubAppCredentials() !== null;

  if (!slug && !canSync && installations.length === 0) {
    return (
      <p className="rounded-lg border p-4 text-sm text-muted-foreground">
        A GitHub App ainda não está configurada neste servidor. O passo a passo está em{" "}
        <code className="font-mono">docs/github-app.md</code>, no repositório do app.
      </p>
    );
  }

  return (
    <>
      <section className="flex flex-col gap-3" aria-labelledby="install">
        <h2 id="install" className="text-lg font-medium">
          Instalação
        </h2>
        <div className="flex flex-wrap items-center gap-3">
          {slug ? (
            <a href={githubInstallUrl(slug)} className={buttonVariants({ size: "sm" })}>
              <ExternalLink aria-hidden />
              Instalar
            </a>
          ) : null}
          {canSync ? <SyncGitHubButton /> : null}
        </div>
        <p className="text-sm text-muted-foreground">
          Para incluir ou tirar repositórios, use “Instalar” (ou “Configurar no GitHub”, abaixo). A
          lista se atualiza sozinha pelos webhooks; “Atualizar lista” busca de novo no GitHub.
        </p>
      </section>

      <section className="flex flex-col gap-4" aria-labelledby="repos">
        <h2 id="repos" className="text-lg font-medium">
          Repositórios acessíveis
        </h2>
        {installations.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhuma instalação ainda.</p>
        ) : (
          installations.map((installation) => (
            <div
              key={installation.id}
              className="flex flex-col gap-3 rounded-lg border p-4"
              aria-label={`Instalação em ${installation.accountLogin}`}
              role="group"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{installation.accountLogin}</span>
                <Badge variant="secondary">
                  {SELECTION[installation.repositorySelection] ?? installation.repositorySelection}
                </Badge>
                {installation.suspendedAt ? <Badge variant="destructive">Suspensa</Badge> : null}
                <a
                  href={
                    installation.accountType === "Organization"
                      ? `https://github.com/organizations/${installation.accountLogin}/settings/installations/${installation.installationId}`
                      : `https://github.com/settings/installations/${installation.installationId}`
                  }
                  className="ml-auto text-sm underline underline-offset-4"
                >
                  Configurar no GitHub
                </a>
              </div>
              {installation.repos.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nenhum repositório.</p>
              ) : (
                <ul className="flex flex-col gap-1 text-sm">
                  {installation.repos.map((repo) => (
                    <li key={repo.id} className="flex items-center gap-2">
                      <a
                        href={`https://github.com/${repo.fullName}`}
                        className="font-mono underline-offset-4 hover:underline"
                      >
                        {repo.fullName}
                      </a>
                      {repo.private ? (
                        <>
                          <Lock aria-hidden className="size-3.5 text-muted-foreground" />
                          <span className="sr-only">(privado)</span>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))
        )}
      </section>
    </>
  );
}
