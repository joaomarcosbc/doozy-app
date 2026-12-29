import type { Metadata } from "next";
import { Suspense } from "react";

import { AiUsageView } from "@/components/settings/ai-usage-view";
import { aiStatus } from "@/server/ai";
import { userServiceContext } from "@/server/auth/service-context";
import { getAiUsage } from "@/server/services/ai-usage";

export const metadata: Metadata = { title: "Uso da IA" };

/** The AI's month (T3.1, RF-50): spend by project and purpose, the cap and whether it was hit. */
export default function AiSettingsPage() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Uso da IA</h1>
        <p className="text-sm text-muted-foreground">
          Toda chamada à IA é registrada com tokens e custo. Só projetos com “Permitir análise por
          IA externa” ligado mandam conteúdo, e a IA só sugere: nada muda sem você aceitar.
        </p>
      </div>
      <Suspense fallback={<p className="text-sm text-muted-foreground">Carregando…</p>}>
        <Usage />
      </Suspense>
    </main>
  );
}

async function Usage() {
  // Reads the session first, so the page is dynamic before the database is touched.
  const svc = await userServiceContext();
  const setup = aiStatus();
  const usage = await getAiUsage(svc, { budgetUsd: setup.budgetUsd });
  return <AiUsageView usage={usage} setup={setup} />;
}
