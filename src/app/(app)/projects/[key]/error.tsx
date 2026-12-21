"use client";

import { Button } from "@/components/ui/button";

export default function BoardError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <h1 className="text-xl font-semibold">Não foi possível carregar o quadro</h1>
      <p className="text-sm text-muted-foreground">Tente de novo em instantes.</p>
      <Button variant="outline" onClick={() => retry()}>
        Tentar de novo
      </Button>
    </main>
  );
}
