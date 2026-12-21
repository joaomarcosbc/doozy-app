import { Settings } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";

import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { STATUS_LABELS } from "@/lib/labels";

import { loadProject } from "./load";

export default function ProjectPage({ params }: PageProps<"/projects/[key]">) {
  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <Project params={params} />
      </Suspense>
    </main>
  );
}

// T1.1: header and columns. T1.2 turns this into the board.
async function Project({ params }: Pick<PageProps<"/projects/[key]">, "params">) {
  const { project } = await loadProject((await params).key);
  return (
    <>
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          {project.icon ? (
            <span aria-hidden className="text-2xl">
              {project.icon}
            </span>
          ) : null}
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{project.name}</h1>
            <p className="font-mono text-sm text-muted-foreground">
              {project.key}
              {project.archivedAt ? (
                <Badge variant="secondary" className="ml-2">
                  Arquivado
                </Badge>
              ) : null}
            </p>
          </div>
        </div>
        <Link
          href={`/projects/${project.key}/settings`}
          className={buttonVariants({ variant: "outline", size: "sm" })}
        >
          <Settings aria-hidden />
          Configurações
        </Link>
      </div>
      {project.description ? (
        <p className="max-w-2xl whitespace-pre-line text-muted-foreground">{project.description}</p>
      ) : null}
      <ol
        aria-label="Colunas"
        className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3"
      >
        {project.columns.map((column) => (
          <li key={column.id} data-testid="column" className="rounded-lg border bg-muted/30 p-3">
            <h2 className="font-medium">{column.name}</h2>
            <p className="text-xs text-muted-foreground">{STATUS_LABELS[column.status]}</p>
          </li>
        ))}
      </ol>
    </>
  );
}
