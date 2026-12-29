import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { SuggestionList } from "@/components/suggestions/suggestion-list";
import { listSuggestions } from "@/server/services/suggestions";

import { loadProject } from "../load";

export const metadata: Metadata = { title: "Sugestões do projeto" };

/** The project's suggestions (T3.1, RF-41): pending ones to decide, and those already decided. */
export default function ProjectSuggestionsPage({
  params,
  searchParams,
}: PageProps<"/projects/[key]/suggestions">) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <Suggestions params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Suggestions({ params, searchParams }: PageProps<"/projects/[key]/suggestions">) {
  const { svc, project } = await loadProject((await params).key, "/suggestions");
  const resolved = (await searchParams).state === "resolved";
  const items = await listSuggestions(svc, {
    project: project.id,
    state: resolved ? "resolved" : "pending",
  });
  const base = `/projects/${project.key}/suggestions`;

  return (
    <>
      <div className="grid gap-1">
        <Link
          href={`/projects/${project.key}`}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          ← {project.name}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Sugestões</h1>
        <p className="text-sm text-muted-foreground">
          Propostas da IA e das regras do Doozy. Nada muda sem você aceitar; aceitar aplica a
          mudança em nome do sistema, citando a sugestão no histórico.
          {project.aiEnabled ? null : (
            <>
              {" "}
              A análise por IA externa está desligada neste projeto (
              <Link href={`/projects/${project.key}/settings#ai`} className="underline">
                configurações
              </Link>
              ).
            </>
          )}
        </p>
      </div>
      <nav aria-label="Filtro das sugestões" className="flex flex-wrap gap-2 text-sm">
        <FilterLink href={base} active={!resolved}>
          Pendentes
        </FilterLink>
        <FilterLink href={`${base}?state=resolved`} active={resolved}>
          Resolvidas
        </FilterLink>
      </nav>
      <SuggestionList
        items={items}
        label={resolved ? "Sugestões resolvidas" : "Sugestões pendentes"}
        empty={resolved ? "Nenhuma sugestão resolvida ainda." : "Nenhuma sugestão pendente."}
      />
    </>
  );
}

function FilterLink({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`rounded-full border px-3 py-1 ${active ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}
    >
      {children}
    </Link>
  );
}
