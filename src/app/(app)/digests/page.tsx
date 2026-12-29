import type { Metadata } from "next";
import { Suspense } from "react";

import { DigestCard } from "@/components/digests/digest-card";
import { GenerateDigestButton } from "@/components/digests/generate-digest-button";
import { AI_ACTION_BLOCK_MESSAGES } from "@/lib/ai-actions";
import { weekLabel, type DigestView } from "@/lib/digest";
import { aiStatus } from "@/server/ai";
import { userServiceContext } from "@/server/auth/service-context";
import { aiActionsBlock } from "@/server/services/ai-actions";
import { digestTargets, listDigests } from "@/server/services/digests";

export const metadata: Metadata = { title: "Resumos semanais" };

/** "Gerar agora" is one model call; give the Server Action the platform's full limit. */
export const maxDuration = 300;

/**
 * The weekly digests (T3.3, RF-44): newest week first, the general digest and then each project.
 * Reads the database only; "Gerar agora" makes last week's digest again (one model call).
 */
export default function DigestsPage() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 sm:p-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Resumos semanais</h1>
        <p className="text-sm text-muted-foreground">
          Toda segunda às 08:00, um resumo da semana anterior (segunda a domingo) de cada projeto
          com análise por IA ligada, e um geral. Os projetos parados vêm dos dados, sem IA. As
          sugestões só mudam algo quando você aceita.
        </p>
      </div>
      <Suspense fallback={<p className="text-sm text-muted-foreground">Carregando…</p>}>
        <Digests />
      </Suspense>
    </main>
  );
}

/** The week's e-mail claimed or carried this digest: it stays as it went (`digest_emailed`). */
const emailedReason = (v: DigestView) =>
  v.emailStatus === "pending" || v.emailStatus === "sent"
    ? "O e-mail desta semana já levou este resumo: ele fica como foi enviado."
    : null;

async function Digests() {
  // Reads the session first, so the page is dynamic before the database is touched.
  const svc = await userServiceContext();
  const setup = aiStatus();
  const [views, targets] = [await listDigests(svc), await digestTargets(svc)];
  const block = await aiActionsBlock(svc, setup, { aiEnabled: true, archivedAt: null });
  const reason = block ? AI_ACTION_BLOCK_MESSAGES[block] : null;

  const byWeek = new Map<string, DigestView[]>();
  byWeek.set(targets.week, []);
  for (const v of views) byWeek.set(v.periodStart, [...(byWeek.get(v.periodStart) ?? []), v]);
  const weeks = [...byWeek.entries()].sort(([a], [b]) => b.localeCompare(a));

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-8">
      {weeks.map(([week, list]) => {
        const current = week === targets.week;
        const general = list.find((v) => v.project === null);
        const projectViews = list.filter((v) => v.project !== null);
        // Last week's AI projects without a digest yet: shown so "Gerar agora" is at hand.
        const missing = current
          ? targets.projects.filter((p) => !projectViews.some((v) => v.project?.key === p.key))
          : [];
        const headingId = `semana-${week}`;
        return (
          <section key={week} aria-labelledby={headingId} className="grid gap-3">
            <h2 id={headingId} className="text-lg font-semibold">
              Semana de {weekLabel(week)}
            </h2>
            {general ? (
              <DigestCard
                digest={general}
                action={
                  current ? (
                    <GenerateDigestButton
                      project={null}
                      label="Gerar de novo"
                      disabledReason={reason ?? emailedReason(general)}
                    />
                  ) : null
                }
              />
            ) : current ? (
              <Missing title="Resumo geral">
                <GenerateDigestButton project={null} label="Gerar agora" disabledReason={reason} />
              </Missing>
            ) : null}
            {projectViews.map((v) => (
              <DigestCard
                key={v.id}
                digest={v}
                action={
                  current && targets.projects.some((p) => p.key === v.project?.key) ? (
                    <GenerateDigestButton
                      project={v.project!.key}
                      label="Gerar de novo"
                      disabledReason={reason ?? emailedReason(v)}
                    />
                  ) : null
                }
              />
            ))}
            {missing.map((p) => (
              <Missing key={p.key} title={`${p.key} — ${p.name}`}>
                <GenerateDigestButton project={p.key} label="Gerar agora" disabledReason={reason} />
              </Missing>
            ))}
            {current && !general && targets.projects.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nenhum projeto com análise por IA ligada: o resumo geral só trará os projetos
                parados.
              </p>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

function Missing({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <article className="grid gap-2 rounded-lg border border-dashed p-4">
      <h3 className="font-semibold">{title}</h3>
      <p className="text-sm text-muted-foreground">Ainda não gerado para esta semana.</p>
      {children}
    </article>
  );
}
