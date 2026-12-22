"use client";

import { GitCompareArrows } from "lucide-react";

import { Button } from "@/components/ui/button";
import type { TaskStatus } from "@/lib/domain";
import { planDivergence } from "@/lib/plan";

/**
 * RF-24: when the plan and the card disagree on "done", say so and offer the move. Never moves on
 * its own; dismissing is simply leaving it.
 */
export function PlanDivergenceNotice({
  task,
  pending,
  onMove,
}: {
  task: { planDone: boolean | null; planRemovedAt: Date | string | null; status: TaskStatus };
  pending: boolean;
  onMove: (status: TaskStatus) => void;
}) {
  const divergence = planDivergence({ ...task, planRemoved: task.planRemovedAt !== null });
  if (!divergence) return null;
  const done = divergence === "done_in_plan";
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 rounded-md border border-violet-500/50 bg-violet-500/10 p-3 text-sm"
    >
      <GitCompareArrows aria-hidden className="size-4 shrink-0" />
      <p className="min-w-0 flex-1">
        {done
          ? "O plano marca esta tarefa como feita, e o cartão ainda não está em Feito."
          : "O cartão está em Feito, mas o plano ainda não marca a tarefa como feita."}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() => onMove(done ? "done" : "todo")}
      >
        {done ? "Mover para Feito" : "Reabrir"}
      </Button>
    </div>
  );
}
