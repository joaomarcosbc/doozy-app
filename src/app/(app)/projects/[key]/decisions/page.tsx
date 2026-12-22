import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { BrainReadNote } from "@/components/brain/brain-read-note";
import { DecisionsTimeline } from "@/components/brain/decisions-timeline";
import { brainLinkUrl } from "@/lib/plan";
import { lastBrainRead, listDecisions } from "@/server/services/brain-content";

import { loadProject } from "../load";

export const metadata: Metadata = { title: "Decisões do projeto" };

/** The project's decisions log (RF-27, PRD 5.11), read from the brain's `decisoes.md`. */
export default function ProjectDecisionsPage({ params }: PageProps<"/projects/[key]/decisions">) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <Decisions params={params} />
      </Suspense>
    </main>
  );
}

async function Decisions({ params }: Pick<PageProps<"/projects/[key]/decisions">, "params">) {
  const { svc, project } = await loadProject((await params).key, "/decisions");
  const decisions = await listDecisions(svc, project.id);
  const read = await lastBrainRead(svc, project.id, "decisions");
  const brain = { source: project.brainSource, repo: project.brainRepo };
  // Links in the ADR cell are relative to the decisions file, as read.
  const from = read?.path ?? project.decisionsPath;

  return (
    <>
      <div className="grid gap-1">
        <Link
          href={`/projects/${project.key}`}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          ← {project.name}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Decisões</h1>
        <BrainReadNote project={project} path={project.decisionsPath} read={read} what="decisões" />
      </div>
      {decisions.length > 0 ? (
        <DecisionsTimeline
          decisions={decisions.map((d) => ({
            id: d.id,
            dateText: d.dateText,
            decidedOn: d.decidedOn,
            decisionMd: d.decisionMd,
            adrMd: d.adrMd,
            links: d.adrLinks.map((l) => ({ ...l, url: brainLinkUrl(brain, from, l.href) })),
          }))}
        />
      ) : read ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          O arquivo de decisões não tem nenhuma linha na tabela Data | Decisão | ADR.
        </p>
      ) : null}
    </>
  );
}
