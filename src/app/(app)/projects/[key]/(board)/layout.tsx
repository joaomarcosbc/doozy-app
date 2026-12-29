import {
  Bot,
  GitCommitHorizontal,
  HeartPulse,
  History,
  Lightbulb,
  MessageCircleQuestionMark,
  Scale,
  Settings,
} from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";

import { AiActionButton } from "@/components/ai/ai-action-button";
import { AddColumnForm } from "@/components/board/add-column-form";
import { BoardColumns } from "@/components/board/board-columns";
import { BoardFilters } from "@/components/board/board-filters";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { AI_ACTION_BLOCK_MESSAGES, gapAnalysisBlock } from "@/lib/ai-actions";
import { todayISO } from "@/lib/dates";
import { aiStatus } from "@/server/ai";
import { aiActionsBlock } from "@/server/services/ai-actions";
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
  const { svc, board } = await loadBoard((await params).key);
  const { project } = board;
  const today = todayISO();
  // Reads the database only: no AI call while rendering.
  const aiBlock = await aiActionsBlock(svc, aiStatus(), project);
  const gapBlock = aiBlock ?? gapAnalysisBlock(project);
  const total = board.columns.reduce((n, c) => n + c.tasks.length, 0);

  return (
    <>
      {/* Wraps: on a phone a long name would push the section links past the screen's edge. */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-0 items-center gap-3">
          {project.icon ? (
            <span aria-hidden className="text-2xl">
              {project.icon}
            </span>
          ) : null}
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight break-words">{project.name}</h1>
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
        <nav aria-label="Seções do projeto" className="flex flex-wrap gap-2">
          <Link
            href={`/projects/${project.key}/questions`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <MessageCircleQuestionMark aria-hidden />
            Perguntas
          </Link>
          <Link
            href={`/projects/${project.key}/decisions`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Scale aria-hidden />
            Decisões
          </Link>
          <Link
            href={`/projects/${project.key}/repo`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <GitCommitHorizontal aria-hidden />
            Repo
          </Link>
          <Link
            href={`/projects/${project.key}/health`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <HeartPulse aria-hidden />
            Saúde
          </Link>
          <Link
            href={`/projects/${project.key}/sessions`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Bot aria-hidden />
            Sessões
          </Link>
          <Link
            href={`/projects/${project.key}/suggestions`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Lightbulb aria-hidden />
            Sugestões
          </Link>
          <Link
            href={`/projects/${project.key}/activity`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <History aria-hidden />
            Atividade
          </Link>
          <Link
            href={`/projects/${project.key}/settings`}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Settings aria-hidden />
            Configurações
          </Link>
        </nav>
      </div>
      {/* Side by side when there's room; stacked on a phone. */}
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <AiActionButton
          action="next_task"
          targetId={project.id}
          projectKey={project.key}
          disabledReason={aiBlock ? AI_ACTION_BLOCK_MESSAGES[aiBlock] : null}
        />
        <AiActionButton
          action="gaps"
          targetId={project.id}
          projectKey={project.key}
          disabledReason={gapBlock ? AI_ACTION_BLOCK_MESSAGES[gapBlock] : null}
        />
      </div>
      {board.epics.length > 0 ? <BoardFilters epics={board.epics} /> : null}
      {total === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nenhum cartão ainda. Use “Adicionar cartão” em qualquer coluna.
        </p>
      ) : null}
      {/* `relative`: absolute descendants (sr-only labels) stay inside the scroller instead of
          widening the page, which made phones zoom the whole app out. */}
      <div className="relative -mx-6 flex min-h-0 flex-1 gap-3 overflow-x-auto px-6 pb-4">
        <BoardColumns
          projectId={project.id}
          projectKey={project.key}
          columns={board.columns}
          epics={board.epics}
          today={today}
        />
        <AddColumnForm projectId={project.id} />
      </div>
    </>
  );
}

function BoardSkeleton() {
  return (
    <div role="status" aria-busy="true" aria-label="Carregando quadro" className="grid gap-4">
      <div className="h-10 w-64 animate-pulse rounded bg-muted/40" />
      <div className="flex gap-3">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="h-64 w-72 shrink-0 animate-pulse rounded-lg bg-muted/40" />
        ))}
      </div>
    </div>
  );
}
