"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useId, useOptimistic, useTransition } from "react";

import { LANES_PARAM, NO_PHASE, PHASE_PARAM } from "@/lib/board-view";
import type { BoardEpic } from "@/server/services/board";

/**
 * Phase filter and lanes (T2.6). The choice lives in the URL, so it survives a reload and can be
 * shared; the board reads it (`BoardColumns`).
 */
export function BoardFilters({ epics }: { epics: BoardEpic[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const uid = useId();
  const [, startTransition] = useTransition();
  // Shown at once; the URL (and the board) follow when the navigation lands.
  const [view, setView] = useOptimistic({
    phase: params.get(PHASE_PARAM) ?? "",
    lanes: params.get(LANES_PARAM) === "fase",
  });
  const { phase, lanes } = view;

  // From the view on screen, not the URL: a second change can come before the first one's
  // navigation lands, and must not undo it.
  const go = (change: Partial<typeof view>) => {
    const target = { ...view, ...change };
    const next = new URLSearchParams(params);
    if (target.phase) next.set(PHASE_PARAM, target.phase);
    else next.delete(PHASE_PARAM);
    if (target.lanes) next.set(LANES_PARAM, "fase");
    else next.delete(LANES_PARAM);
    const query = next.toString();
    startTransition(() => {
      setView(target);
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <div className="flex min-w-0 items-center gap-2">
        <label htmlFor={`${uid}-phase`} className="text-muted-foreground">
          Fase
        </label>
        <select
          id={`${uid}-phase`}
          value={phase}
          onChange={(e) => go({ phase: e.target.value })}
          className="h-8 max-w-[16rem] min-w-0 truncate rounded-lg border border-input bg-transparent px-2 text-sm dark:bg-input/30"
        >
          <option value="">Todas</option>
          {epics.map((e) => (
            <option key={e.id} value={e.planRef}>
              {e.title}
            </option>
          ))}
          <option value={NO_PHASE}>Sem fase</option>
        </select>
      </div>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={lanes}
          onChange={(e) => go({ lanes: e.target.checked })}
          className="size-4"
        />
        Raias por fase
      </label>
    </div>
  );
}
