"use client";

import { Archive, ArchiveRestore } from "lucide-react";
import { useActionState } from "react";

import { Button } from "@/components/ui/button";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";

export function ArchiveProjectButton({
  archived,
  action,
}: {
  archived: boolean;
  action: () => Promise<FormState>;
}) {
  const [state, formAction, pending] = useActionState(action, INITIAL_FORM_STATE);
  return (
    <form action={formAction} className="flex items-center gap-3">
      <Button type="submit" variant="outline" disabled={pending}>
        {archived ? <ArchiveRestore aria-hidden /> : <Archive aria-hidden />}
        {archived ? "Desarquivar" : "Arquivar projeto"}
      </Button>
      <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
        {state.message}
      </p>
    </form>
  );
}
