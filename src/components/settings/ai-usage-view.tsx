import Link from "next/link";

import { formatDateTime } from "@/lib/dates";
import { SUGGESTION_ORIGIN_LABELS } from "@/lib/labels";
import type { AiUsage } from "@/server/services/ai-usage";

const usd = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const tokens = new Intl.NumberFormat("pt-BR");

const STATUS = { ok: "ok", error: "erro", blocked_budget: "bloqueada pelo teto" } as const;

export type AiSetup = {
  configured: boolean;
  model: string;
  modelPriced: boolean;
  budgetUsd: number;
};

/**
 * The AI's month (T3.1, RF-50): spend against the cap, by project and purpose. Pure rendering of
 * `getAiUsage`, so a test can check the cap warning without a session.
 */
export function AiUsageView({ usage, setup }: { usage: AiUsage; setup: AiSetup }) {
  const [year, month] = usage.month.split("-");
  const share = usage.budgetUsd > 0 ? Math.min(1, usage.spentUsd / usage.budgetUsd) : 1;
  return (
    <div className="grid gap-6">
      {usage.reached ? (
        <div
          role="alert"
          className="grid gap-1 rounded-lg border border-destructive/50 bg-destructive/10 p-3 text-sm"
        >
          <p className="font-medium">Teto mensal de IA atingido.</p>
          <p>
            Nenhuma chamada à IA sai até o próximo mês ou até você subir o teto
            (AI_MONTHLY_BUDGET_USD).
            {usage.blocked > 0
              ? ` ${usage.blocked} ${usage.blocked === 1 ? "chamada foi bloqueada" : "chamadas foram bloqueadas"} neste mês.`
              : ""}
          </p>
        </div>
      ) : null}
      {!setup.configured ? (
        <p role="status" className="rounded-lg border border-dashed p-3 text-sm">
          A IA está desligada neste servidor: falta a variável ANTHROPIC_API_KEY. As sugestões das
          regras continuam funcionando.
        </p>
      ) : null}
      {setup.configured && !setup.modelPriced ? (
        <p role="status" className="rounded-lg border border-destructive/50 p-3 text-sm">
          O modelo {setup.model} não está na tabela de preços: nenhuma chamada sai até ele entrar lá
          ou AI_MODEL mudar.
        </p>
      ) : null}

      <section aria-labelledby="ai-month" className="grid gap-2">
        <h2 id="ai-month" className="text-lg font-medium">
          Gasto em {month}/{year}
        </h2>
        <p className="text-2xl font-semibold tabular-nums">
          {usd.format(usage.spentUsd)}{" "}
          <span className="text-base font-normal text-muted-foreground">
            de {usd.format(usage.budgetUsd)}
          </span>
        </p>
        <div
          role="meter"
          aria-label="Gasto do mês em relação ao teto"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(share * 100)}
          className="h-2 overflow-hidden rounded-full bg-muted"
        >
          <div
            className={`h-full ${usage.reached ? "bg-destructive" : "bg-primary"}`}
            style={{ width: `${share * 100}%` }}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          Modelo {setup.model}. O mês segue o horário de Brasília; o teto zera no dia 1º.
        </p>
      </section>

      <section aria-labelledby="ai-by-project" className="grid gap-2">
        <h2 id="ai-by-project" className="text-lg font-medium">
          Por projeto e finalidade
        </h2>
        {usage.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhuma chamada neste mês.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1 pr-3 font-medium">Projeto</th>
                  <th className="py-1 pr-3 font-medium">Finalidade</th>
                  <th className="py-1 pr-3 text-right font-medium">Chamadas</th>
                  <th className="py-1 pr-3 text-right font-medium">Tokens</th>
                  <th className="py-1 text-right font-medium">Custo</th>
                </tr>
              </thead>
              <tbody>
                {usage.rows.map((r) => (
                  <tr key={`${r.project?.id ?? "all"}-${r.purpose}`} className="border-t">
                    <td className="py-1 pr-3">
                      {r.project ? (
                        <Link
                          href={`/projects/${r.project.key}`}
                          className="font-mono underline-offset-4 hover:underline"
                          title={r.project.name}
                        >
                          {r.project.key}
                        </Link>
                      ) : (
                        "Geral"
                      )}
                    </td>
                    <td className="py-1 pr-3">{SUGGESTION_ORIGIN_LABELS[r.purpose]}</td>
                    <td className="py-1 pr-3 text-right tabular-nums">
                      {r.runs}
                      {r.errors ? ` (${r.errors} com erro)` : ""}
                    </td>
                    <td className="py-1 pr-3 text-right tabular-nums">
                      {tokens.format(r.inputTokens)} + {tokens.format(r.outputTokens)}
                    </td>
                    <td className="py-1 text-right tabular-nums">{usd.format(r.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {usage.recent.length > 0 ? (
        <section aria-labelledby="ai-recent" className="grid gap-2">
          <h2 id="ai-recent" className="text-lg font-medium">
            Últimas chamadas
          </h2>
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-1 text-sm">
            {usage.recent.map((run) => (
              <li key={run.id} className="flex flex-wrap gap-x-2 text-muted-foreground">
                <time dateTime={run.createdAt.toISOString()}>{formatDateTime(run.createdAt)}</time>
                <span className="text-foreground">{SUGGESTION_ORIGIN_LABELS[run.purpose]}</span>
                <span className="font-mono">{run.projectKey ?? "geral"}</span>
                <span>{STATUS[run.status]}</span>
                {run.error && run.status === "error" ? (
                  <span className="break-all">({run.error})</span>
                ) : null}
                <span className="tabular-nums">{usd.format(Number(run.costUsd))}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
