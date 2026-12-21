"use client";

import { Button } from "@/components/ui/button";

/** Asks first: revoking cuts off every agent using the token on its next request. */
export function RevokeTokenButton({ name, action }: { name: string; action: () => Promise<void> }) {
  return (
    <form
      action={action}
      onSubmit={(event) => {
        if (!confirm(`Revogar o token “${name}”? Os agentes que o usam perdem o acesso na hora.`)) {
          event.preventDefault();
        }
      }}
    >
      <Button type="submit" variant="destructive" size="sm" aria-label={`Revogar ${name}`}>
        Revogar
      </Button>
    </form>
  );
}
