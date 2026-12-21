"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type { FormState } from "@/lib/form-state";

/**
 * Runs a Server Action and reports back. On `version_conflict` it re-reads the card (PRD 5.5) and
 * the warning stays on screen: the panel is keyed by card, not version, so it keeps this state.
 */
export function useMutation() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<FormState>({});
  const run = (action: () => Promise<FormState>, onDone?: () => void) =>
    startTransition(async () => {
      const next = await action();
      setResult(next);
      if (next.ok) onDone?.();
      // Stale data (a version conflict, or something deleted elsewhere): read it again.
      else if (!next.fieldErrors) router.refresh();
    });
  return { pending, result, run };
}
