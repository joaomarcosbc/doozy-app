import { CircleCheck, CircleHelp, CircleX, TriangleAlert } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { RunHealthButton } from "@/components/projects/run-health-button";
import {
  HEALTH_RULE_LABELS,
  HEALTH_STATUS_LABELS,
  overallStatus,
  type HealthFinding,
  type HealthRuleResult,
  type HealthStatus,
  type HealthTarget,
  type HealthTrigger,
} from "@/lib/brain-health";
import { formatDateTime } from "@/lib/dates";
import { getBrainHealth } from "@/server/services/brain-health";

import { runBrainHealthAction } from "../../actions";
import { loadProject } from "../load";

export const metadata: Metadata = { title: "Saúde do projeto" };

const TRIGGER_LABELS: Record<HealthTrigger, string> = {
  import: "depois da importação do plano",
  schedule: "na verificação diária",
  manual: "pelo Rodar agora",
};

/**
 * Brain health and plan × code divergence (T3.2, RF-42, RF-43, PRD 5.15): one light per rule and
 * what each found, as of the last run. Reads the database only: rendering never calls GitHub.
 */
export default function ProjectHealthPage({ params }: PageProps<"/projects/[key]/health">) {
  return (
    <main className="mx-auto grid w-full max-w-3xl flex-1 grid-cols-[minmax(0,1fr)] content-start gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <HealthPanel params={params} />
      </Suspense>
    </main>
  );
}

async function HealthPanel({ params }: Pick<PageProps<"/projects/[key]/health">, "params">) {
  const { svc, project } = await loadProject((await params).key, "/health");
  const health = await getBrainHealth(svc, project.id);
  const results = health.run?.results ?? [];
  const overall = overallStatus(results);

  return (
    <>
      <div className="grid gap-1">
        <Link
          href={`/projects/${project.key}`}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          ← {project.name}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Saúde do brain</h1>
        <p className="text-sm text-muted-foreground">
          Regras sem IA sobre o brain, o plano e o repo do app. Rodam depois de cada importação, uma
          vez por dia e quando você pede. O que pede ação vira{" "}
          <Link href={`/projects/${project.key}/suggestions`} className="underline">
            sugestão
          </Link>
          .
        </p>
      </div>
      {!health.applicable ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          {project.archivedAt
            ? "Projeto arquivado: a saúde não é verificada."
            : "Este projeto não tem brain nem repo do app. "}
          {project.archivedAt ? null : (
            <Link href={`/projects/${project.key}/settings`} className="underline">
              Vincule nas configurações.
            </Link>
          )}
        </p>
      ) : (
        <>
          <div className="grid gap-3">
            {health.run ? (
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                <Light status={overall} />
                <span className="text-muted-foreground">
                  Última verificação em {formatDateTime(health.run.ranAt)},{" "}
                  {TRIGGER_LABELS[health.run.trigger as HealthTrigger] ?? health.run.trigger}.
                </span>
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">Ainda não verificado.</p>
            )}
            <RunHealthButton action={runBrainHealthAction.bind(null, project.id)} />
          </div>
          {results.length > 0 ? (
            <ul aria-label="Regras" className="grid grid-cols-[minmax(0,1fr)] gap-3">
              {results.map((r) => (
                <Rule key={r.rule} result={r} />
              ))}
            </ul>
          ) : null}
        </>
      )}
    </>
  );
}

const LIGHTS: Record<HealthStatus, { icon: typeof CircleCheck; className: string }> = {
  ok: { icon: CircleCheck, className: "text-emerald-700 dark:text-emerald-300" },
  warning: { icon: TriangleAlert, className: "text-amber-700 dark:text-amber-300" },
  error: { icon: CircleX, className: "text-destructive" },
  no_data: { icon: CircleHelp, className: "text-muted-foreground" },
};

/** A light: icon and word, so it doesn't rely on color. */
function Light({ status }: { status: HealthStatus }) {
  const { icon: Icon, className } = LIGHTS[status];
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 text-xs font-medium ${className}`}>
      <Icon aria-hidden className="size-4" />
      {HEALTH_STATUS_LABELS[status]}
    </span>
  );
}

function Rule({ result }: { result: HealthRuleResult }) {
  const label = HEALTH_RULE_LABELS[result.rule];
  const id = `rule-${result.rule}`;
  return (
    <li aria-labelledby={id} className="grid gap-2 rounded-lg border p-3 text-sm">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id={id} className="min-w-0 font-medium break-words">
          {label.title}
        </h2>
        <Light status={result.status} />
      </div>
      {result.findings.length > 0 ? (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1">
          {result.findings.map((f, i) => (
            <Finding key={i} finding={f} />
          ))}
        </ul>
      ) : null}
      {result.note ? <p className="text-xs text-muted-foreground">{result.note}</p> : null}
    </li>
  );
}

function Finding({ finding }: { finding: HealthFinding }) {
  return (
    <li className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <Target target={finding.target} />
      <span className="min-w-0 break-words text-muted-foreground">{finding.message}</span>
    </li>
  );
}

const linkClass = "shrink-0 font-mono text-xs underline-offset-4 hover:underline break-all";

function Target({ target }: { target: HealthTarget }) {
  switch (target.type) {
    case "task":
    case "question":
      return (
        <Link href={target.href} className={linkClass}>
          {target.ref}
        </Link>
      );
    case "pr":
      return (
        <a href={target.url} target="_blank" rel="noopener noreferrer" className={linkClass}>
          #{target.number}
        </a>
      );
    case "file":
    case "branch": {
      const text = target.type === "file" ? target.path : target.name;
      return target.url ? (
        <a href={target.url} target="_blank" rel="noopener noreferrer" className={linkClass}>
          {text}
        </a>
      ) : (
        <span className="shrink-0 font-mono text-xs break-all">{text}</span>
      );
    }
    case "project":
      return null;
  }
}
