import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { SessionTimeline } from "@/components/sessions/session-timeline";
import { buttonVariants } from "@/components/ui/button";
import { listAgentSessions } from "@/server/services/agent-sessions";

import { loadProject } from "../load";

export const metadata: Metadata = { title: "Sessões de agente" };

/**
 * Agent sessions (T3.6, RF-49): each agent's path on each card of the project, from claim to
 * merge, with durations; `?agente=<token name>` shows one agent's. Reads only the database.
 */
export default function ProjectSessionsPage({
  params,
  searchParams,
}: PageProps<"/projects/[key]/sessions">) {
  return (
    <main className="mx-auto grid w-full max-w-3xl flex-1 grid-cols-[minmax(0,1fr)] content-start gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <Sessions params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Sessions({ params, searchParams }: PageProps<"/projects/[key]/sessions">) {
  const { svc, project } = await loadProject((await params).key, "/sessions");
  const raw = (await searchParams).agente;
  const agent = typeof raw === "string" && raw ? raw : undefined;
  const { sessions, agents } = await listAgentSessions(svc, { project: project.id, agent });
  const base = `/projects/${project.key}/sessions`;
  return (
    <>
      <div className="grid gap-1">
        <Link
          href={`/projects/${project.key}`}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          ← {project.name}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Sessões de agente</h1>
        <p className="text-sm text-muted-foreground">
          O caminho de cada agente em cada cartão: claim, comentários, PR e merge, com a duração de
          cada etapa.
        </p>
      </div>
      {agents.length > 0 ? (
        <nav aria-label="Filtrar por agente" className="flex flex-wrap gap-2">
          <Link
            href={base}
            aria-current={agent ? undefined : "page"}
            className={buttonVariants({ variant: agent ? "outline" : "secondary", size: "sm" })}
          >
            Todos
          </Link>
          {agents.map((name) => (
            <Link
              key={name}
              href={`${base}?agente=${encodeURIComponent(name)}`}
              aria-current={agent === name ? "page" : undefined}
              className={buttonVariants({
                variant: agent === name ? "secondary" : "outline",
                size: "sm",
              })}
            >
              {name}
            </Link>
          ))}
        </nav>
      ) : null}
      {sessions.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          {agent
            ? `Nenhuma sessão de ${agent} neste projeto.`
            : "Nenhum agente pegou um cartão deste projeto ainda. Uma sessão começa quando um agente chama claim_task."}
        </p>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-3">
          {sessions.map((s) => (
            <li key={`${s.task.id}-${s.agent.id}`}>
              <SessionTimeline session={s} showTask />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
