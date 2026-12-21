import { Settings } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";

import { AddCardForm } from "@/components/board/add-card-form";
import { AddColumnForm } from "@/components/board/add-column-form";
import { ColumnHeader } from "@/components/board/column-header";
import { TaskCard } from "@/components/board/task-card";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { todayISO } from "@/lib/dates";
import { loadBoard } from "../load";

/** The board (T1.2). `children` is the open card's panel, if any (tasks/[n]). */
export default function BoardLayout({ params, children }: LayoutProps<"/projects/[key]">) {
  return (
    <main className="flex min-h-0 w-full flex-1 flex-col gap-4 p-6">
      <Suspense fallback={<BoardSkeleton />}>
        <Board params={params} />
      </Suspense>
      {children}
    </main>
  );
}

async function Board({ params }: Pick<LayoutProps<"/projects/[key]">, "params">) {
  const { board } = await loadBoard((await params).key);
  const { project } = board;
  const today = todayISO();
  const columnIds = board.columns.map((c) => c.id);
  const total = board.columns.reduce((n, c) => n + c.tasks.length, 0);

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
      {total === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nenhum cartão ainda. Use “Adicionar cartão” em qualquer coluna.
        </p>
      ) : null}
      <div className="-mx-6 flex min-h-0 flex-1 gap-3 overflow-x-auto px-6 pb-4">
        <ol aria-label="Quadro" className="flex gap-3">
          {board.columns.map((column) => (
            <li
              key={column.id}
              data-testid="column"
              aria-label={column.name}
              className="flex w-72 shrink-0 flex-col gap-3 rounded-lg bg-muted/40 p-3"
            >
              <ColumnHeader
                key={`${column.id}:${column.version}:${column.position}`}
                column={column}
                count={column.tasks.length}
                projectId={project.id}
                columnIds={columnIds}
              />
              {column.tasks.length === 0 ? (
                <p className="rounded-md border border-dashed p-3 text-center text-xs text-muted-foreground">
                  Vazia
                </p>
              ) : (
                <ul className="grid gap-2">
                  {column.tasks.map((task) => (
                    <li key={task.id}>
                      <Link
                        href={`/projects/${project.key}/tasks/${task.number}`}
                        scroll={false}
                        className="block rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                      >
                        <TaskCard task={task} projectKey={project.key} today={today} />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              <AddCardForm projectId={project.id} columnId={column.id} columnName={column.name} />
            </li>
          ))}
        </ol>
        <AddColumnForm projectId={project.id} />
      </div>
    </>
  );
}

function BoardSkeleton() {
  return (
    <div aria-busy="true" aria-label="Carregando quadro" className="grid gap-4">
      <div className="h-10 w-64 animate-pulse rounded bg-muted/40" />
      <div className="flex gap-3">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="h-64 w-72 shrink-0 animate-pulse rounded-lg bg-muted/40" />
        ))}
      </div>
    </div>
  );
}
