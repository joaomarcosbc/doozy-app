"use client";

import { Check, ClipboardCopy } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";

/** "Copiar prompt para agente" (PRD 5.13). The text is built on the server (`buildAgentPrompt`). */
export function CopyPromptButton({ prompt }: { prompt: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const t = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={async () => {
          // No clipboard API outside a secure context (plain http on the LAN): say so.
          try {
            await navigator.clipboard.writeText(prompt);
            setState("copied");
          } catch {
            setState("failed");
          }
        }}
      >
        {state === "copied" ? <Check aria-hidden /> : <ClipboardCopy aria-hidden />}
        {state === "copied" ? "Prompt copiado" : "Copiar prompt para agente"}
      </Button>
      {state === "failed" ? (
        <p role="alert" className="text-xs text-destructive">
          Não consegui copiar. O navegador bloqueou a área de transferência.
        </p>
      ) : null}
    </div>
  );
}
