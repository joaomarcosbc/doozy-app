import {
  Bot,
  CircleCheck,
  ClipboardCheck,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  MessageSquare,
} from "lucide-react";
import Link from "next/link";

import { formatDateTime, formatDuration } from "@/lib/dates";
import { STATUS_LABELS } from "@/lib/labels";
import type { AgentSession, SessionEventKind } from "@/server/services/agent-sessions";

const EVENT_LABELS: Record<SessionEventKind, string> = {
  claim: "Pegou o cartão (claim)",
  comment: "Comentou",
  pr_opened: "PR ligado",
  pr_merged: "PR mergeado",
  pr_closed: "PR fechado sem merge",
  review: "Revisão de critérios",
  done: "Cartão em Feito",
};

const EVENT_ICONS = {
  claim: Bot,
  comment: MessageSquare,
  pr_opened: GitPullRequest,
  pr_merged: GitMerge,
  pr_closed: GitPullRequestClosed,
  review: ClipboardCheck,
  done: CircleCheck,
} as const;

const duration = (ms: number | null) => (ms === null ? "—" : formatDuration(ms));

/**
 * One agent's work on one card (T3.6, RF-49): claim → comments → PR → merge, with durations.
 * Server-rendered; reads only what the session service gave it.
 */
export function SessionTimeline({
  session,
  showTask = false,
}: {
  session: AgentSession;
  /** On the project's screen: the card's ref and title as a link. */
  showTask?: boolean;
}) {
  const { task, agent, durations } = session;
  return (
    <article
      aria-label={`Sessão de ${agent.name} em ${task.ref}`}
      className="grid grid-cols-[minmax(0,1fr)] gap-3 rounded-lg border p-3 text-sm"
    >
      <header className="grid min-w-0 gap-1">
        {showTask ? (
          <Link
            href={task.href}
            className="min-w-0 font-medium break-words underline-offset-4 hover:underline"
          >
            <span className="font-mono text-muted-foreground">{task.ref}</span> {task.title}
          </Link>
        ) : null}
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
          <span className="inline-flex items-center gap-1 font-medium text-foreground">
            <Bot aria-hidden className="size-3.5" />
            {agent.name}
          </span>
          <span>desde {formatDateTime(session.startedAt)}</span>
          <span>· {STATUS_LABELS[task.status]}</span>
          {session.endedAt ? null : <span>· em andamento</span>}
        </p>
      </header>
      <dl className="grid grid-cols-3 gap-2 text-xs">
        <div className="grid gap-0.5">
          <dt className="text-muted-foreground">Claim → PR</dt>
          <dd className="font-medium">{duration(durations.toPullRequest)}</dd>
        </div>
        <div className="grid gap-0.5">
          <dt className="text-muted-foreground">PR → merge</dt>
          <dd className="font-medium">{duration(durations.toMerge)}</dd>
        </div>
        <div className="grid gap-0.5">
          <dt className="text-muted-foreground">Total</dt>
          <dd className="font-medium">{duration(durations.total)}</dd>
        </div>
      </dl>
      <ol aria-label="Linha do tempo" className="grid grid-cols-[minmax(0,1fr)] gap-2">
        {session.events.map((e, i) => {
          const Icon = EVENT_ICONS[e.kind];
          return (
            <li key={`${e.kind}-${+e.at}-${i}`} className="flex min-w-0 gap-2">
              <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <div className="grid min-w-0 flex-1 gap-0.5">
                <p className="flex min-w-0 flex-wrap gap-x-2">
                  <span className="font-medium">{EVENT_LABELS[e.kind]}</span>
                  <time dateTime={e.at.toISOString()} className="text-xs text-muted-foreground">
                    {formatDateTime(e.at)}
                  </time>
                </p>
                {e.url ? (
                  <a
                    href={e.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-w-0 break-words text-muted-foreground underline-offset-4 hover:underline"
                  >
                    {e.text ?? e.url}
                  </a>
                ) : e.text ? (
                  <p className="min-w-0 break-words whitespace-pre-line text-muted-foreground">
                    {e.text}
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </article>
  );
}
