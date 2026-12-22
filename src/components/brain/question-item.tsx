import Link from "next/link";

import { MarkdownView } from "@/components/markdown";
import { Badge } from "@/components/ui/badge";
import type { QuestionState } from "@/lib/domain";
import { QUESTION_STATE_LABELS } from "@/lib/labels";
import type { QuestionItem as Question } from "@/server/services/brain-content";

export const QUESTION_STATE_STYLES: Record<QuestionState, string> = {
  open: "border-orange-500/50 bg-orange-500/10 text-orange-800 dark:text-orange-200",
  partial: "border-amber-500/50 bg-amber-500/10 text-amber-800 dark:text-amber-200",
  answered: "border-emerald-500/50 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200",
};

export function QuestionStateBadge({ state }: { state: QuestionState }) {
  return (
    <Badge variant="outline" className={QUESTION_STATE_STYLES[state]}>
      {QUESTION_STATE_LABELS[state]}
    </Badge>
  );
}

/**
 * One brain question (PRD 5.10), read-only: it is answered in the brain. `anchor` makes it the
 * target of `#P3` links (from the card's pendencies).
 */
export function QuestionItem({
  question: q,
  anchor = false,
  showGroup = false,
}: {
  question: Question;
  anchor?: boolean;
  showGroup?: boolean;
}) {
  const id = anchor ? q.ref : undefined;
  return (
    <li
      id={id}
      aria-label={`${q.ref}: ${QUESTION_STATE_LABELS[q.state]}`}
      className="grid scroll-mt-20 grid-cols-[minmax(0,1fr)] gap-2 rounded-lg border bg-card p-3 text-sm target:ring-2 target:ring-ring"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs font-medium">{q.ref}</span>
        <QuestionStateBadge state={q.state} />
        {q.who ? (
          <span className="text-xs text-muted-foreground">
            Quem: <span className="font-medium text-foreground">{q.who}</span>
          </span>
        ) : null}
        {showGroup && q.groupTitle ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground">{q.groupTitle}</span>
        ) : null}
      </div>
      <MarkdownView>{q.questionMd}</MarkdownView>
      {q.contextMd ? (
        <div className="text-xs text-muted-foreground">
          <span className="font-medium">Por que importa:</span>{" "}
          <MarkdownView className="inline [&>p]:inline">{q.contextMd}</MarkdownView>
        </div>
      ) : null}
      {q.answerMd ? (
        <div className="rounded-md bg-muted/40 p-2 text-xs">
          <span className="font-medium">Resposta:</span>{" "}
          <MarkdownView className="inline [&>p]:inline">{q.answerMd}</MarkdownView>
        </div>
      ) : null}
      {q.citedBy.length > 0 ? (
        <p className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span>Pendência em:</span>
          {q.citedBy.map((c) => (
            <Link
              key={c.id}
              href={`/projects/${q.project.key}/tasks/${c.number}`}
              className="min-w-0 break-words underline-offset-4 hover:text-foreground hover:underline"
            >
              <span className="font-mono">{c.ref}</span> {c.title}
            </Link>
          ))}
        </p>
      ) : null}
    </li>
  );
}
