"use client";

import { RefreshCw } from "lucide-react";
import { useActionState } from "react";

import { syncGitHubAction, type SyncState } from "@/app/(app)/settings/github/actions";
import { Button } from "@/components/ui/button";

const IDLE: SyncState = { status: "idle" };

export function SyncGitHubButton() {
  const [state, formAction, pending] = useActionState(syncGitHubAction, IDLE);
  return (
    <form action={formAction} className="flex flex-wrap items-center gap-3">
      <Button type="submit" variant="outline" size="sm" disabled={pending}>
        <RefreshCw aria-hidden className={pending ? "animate-spin" : undefined} />
        Atualizar lista
      </Button>
      <p
        role="status"
        className={
          state.status === "error" ? "text-sm text-destructive" : "text-sm text-muted-foreground"
        }
      >
        {state.status === "idle" ? "" : state.message}
      </p>
    </form>
  );
}
