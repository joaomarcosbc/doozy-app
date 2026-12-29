import { acceptSuggestionAction, dismissSuggestionAction } from "@/app/(app)/suggestion-actions";
import type { SuggestionItem } from "@/server/services/suggestions";

import { SuggestionCard } from "./suggestion-card";

/** Suggestions with their actions bound (T3.1). Server component: binds the ids. */
export function SuggestionList({
  items,
  label,
  showProject = false,
  empty,
}: {
  items: SuggestionItem[];
  label: string;
  showProject?: boolean;
  empty: string;
}) {
  if (items.length === 0) {
    return (
      <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">
        {empty}
      </p>
    );
  }
  return (
    <ul aria-label={label} className="grid grid-cols-[minmax(0,1fr)] gap-2">
      {items.map((s) => (
        <SuggestionCard
          key={s.id}
          suggestion={s}
          showProject={showProject}
          accept={acceptSuggestionAction.bind(null, s.id)}
          dismiss={dismissSuggestionAction.bind(null, s.id)}
        />
      ))}
    </ul>
  );
}
