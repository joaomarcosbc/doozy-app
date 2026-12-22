import { CircleCheck, CircleDashed, CircleX } from "lucide-react";

import type { CiState } from "@/lib/domain";
import { CI_LABELS } from "@/lib/github";

/** A PR's CI (RF-29), as an icon with its label for screen readers, or with the label shown. */
export function CiBadge({ ci, compact = false }: { ci: CiState; compact?: boolean }) {
  const Icon = ci === "success" ? CircleCheck : ci === "failure" ? CircleX : CircleDashed;
  const tone =
    ci === "success"
      ? "text-emerald-600 dark:text-emerald-300"
      : ci === "failure"
        ? "text-destructive"
        : "text-amber-600 dark:text-amber-300";
  return (
    <span className={`inline-flex items-center gap-1 ${tone}`} title={CI_LABELS[ci]}>
      <Icon aria-hidden className={`size-3.5 ${ci === "pending" ? "animate-pulse" : ""}`} />
      <span className={compact ? "sr-only" : "text-xs"}>{CI_LABELS[ci]}</span>
    </span>
  );
}
