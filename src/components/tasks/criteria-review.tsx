"use client";

import { ClipboardCheck } from "lucide-react";
import { useId } from "react";

import { reviewCriteriaAction } from "@/app/(app)/task-actions";
import { useMutation } from "@/components/tasks/use-mutation";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/dates";
import type { PrReviewStatus, ReviewVerdict } from "@/lib/domain";
import { REVIEW_STATUS_LABELS, reviewReasonMessage } from "@/lib/review";

/** A review as the panel shows it (plain data from the server). */
export type ReviewSummary = {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  status: PrReviewStatus;
  error: string | null;
  verdicts: ReviewVerdict[];
  at: Date;
};

const count = (v: ReviewVerdict[], kind: ReviewVerdict) => v.filter((x) => x === kind).length;

/**
 * "Revisão de critérios" (T3.6, RF-48) on the card: the reviews so far and "Revisar critérios",
 * which reviews the card's PR against its criteria now. The verdicts themselves are the
 * reviewer's comment, below.
 */
export function CriteriaReview({
  taskId,
  blocker,
  reviews,
}: {
  taskId: string;
  /** Why it can't run now, or null. */
  blocker: string | null;
  reviews: ReviewSummary[];
}) {
  const uid = useId();
  const { pending, result, run } = useMutation();
  return (
    <section aria-labelledby={`${uid}-h`} className="grid min-w-0 gap-2">
      <h3 id={`${uid}-h`} className="text-sm font-medium">
        Revisão de critérios
      </h3>
      {reviews.length > 0 ? (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1 text-sm">
          {reviews.map((r) => (
            <li key={r.id} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="font-mono text-xs text-muted-foreground">
                #{r.prNumber} · {r.headSha.slice(0, 7)}
              </span>
              <span>
                {r.status === "done"
                  ? `✅ ${count(r.verdicts, "met")} · ❌ ${count(r.verdicts, "not_met")} · ❔ ${count(r.verdicts, "unverifiable")}`
                  : REVIEW_STATUS_LABELS[r.status]}
              </span>
              {r.status !== "done" && r.error ? (
                <span className="text-xs text-muted-foreground">
                  {reviewReasonMessage(r.error)}
                </span>
              ) : null}
              <span className="text-xs text-muted-foreground">{formatDateTime(r.at)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {blocker ? (
        <p className="text-sm text-muted-foreground">{reviewReasonMessage(blocker)}</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => run(() => reviewCriteriaAction(taskId))}
          >
            <ClipboardCheck aria-hidden />
            {pending ? "Revisando… (pode levar alguns minutos)" : "Revisar critérios"}
          </Button>
        </div>
      )}
      {result.message ? (
        <p
          role="status"
          className={`text-sm ${result.ok ? "text-muted-foreground" : "text-destructive"}`}
        >
          {result.message}
        </p>
      ) : null}
    </section>
  );
}
