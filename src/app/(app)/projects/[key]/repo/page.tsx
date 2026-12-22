import { CircleCheck, CircleDashed, CircleX, GitPullRequest, Rocket } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { SyncRepoButton } from "@/components/projects/sync-repo-button";
import { CiBadge } from "@/components/tasks/ci-badge";
import { Badge } from "@/components/ui/badge";
import { APP_TIME_ZONE, formatDateTime } from "@/lib/dates";
import { DEPLOY_STATE_LABELS, deployTone, groupCommitsByDay } from "@/lib/github";
import {
  getRepoActivity,
  SHOWN_DAYS,
  type RepoActivity,
  type RepoDeployment,
} from "@/server/services/repo-activity";

import { syncRepoActivityAction } from "../../actions";
import { loadProject } from "../load";

export const metadata: Metadata = { title: "Repo do projeto" };

/**
 * The app repo's activity (T2.9, RF-30): latest deploys, open PRs with their CI, and the default
 * branch's commits of the last 7 days, by day. Read from the database only (webhooks and syncs
 * fill it): rendering never calls GitHub.
 */
export default function ProjectRepoPage({ params }: PageProps<"/projects/[key]/repo">) {
  return (
    <main className="mx-auto grid w-full max-w-3xl flex-1 grid-cols-[minmax(0,1fr)] content-start gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <RepoPanel params={params} />
      </Suspense>
    </main>
  );
}

async function RepoPanel({ params }: Pick<PageProps<"/projects/[key]/repo">, "params">) {
  const { svc, project } = await loadProject((await params).key, "/repo");
  const data = await getRepoActivity(svc, project.id);

  return (
    <>
      <div className="grid gap-1">
        <Link
          href={`/projects/${project.key}`}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          ← {project.name}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Atividade do repo</h1>
        {data.repo ? (
          <p className="text-sm break-words text-muted-foreground">
            <a
              href={`https://github.com/${data.repo}`}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono text-foreground underline-offset-4 hover:underline"
            >
              {data.repo}
            </a>
            {" · "}
            {data.syncedAt
              ? `sincronizado em ${formatDateTime(data.syncedAt)}`
              : "ainda não sincronizado"}
            . Os webhooks da GitHub App mantêm o painel em dia.
          </p>
        ) : null}
      </div>
      {data.repo ? (
        <>
          <SyncRepoButton action={syncRepoActivityAction.bind(null, project.id)} />
          <Deployments deployments={data.deployments} />
          <PullRequests data={data} />
          <Commits data={data} />
        </>
      ) : (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          Este projeto não tem repo do app.{" "}
          <Link href={`/projects/${project.key}/settings`} className="underline">
            Vincule um nas configurações
          </Link>{" "}
          para ver commits, PRs e deploys.
        </p>
      )}
    </>
  );
}

const TIME = new Intl.DateTimeFormat("pt-BR", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: APP_TIME_ZONE,
});

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function Deployments({ deployments }: { deployments: RepoDeployment[] }) {
  return (
    <section aria-labelledby="deploys-heading" className="grid gap-2">
      <h2 id="deploys-heading" className="flex items-center gap-2 text-lg font-medium">
        <Rocket aria-hidden className="size-4" />
        Último deploy
      </h2>
      {deployments.length === 0 ? (
        <Empty>
          Nenhum deploy registrado. Eles chegam pelos status de deployment do GitHub (a Vercel, por
          exemplo, cria um a cada deploy).
        </Empty>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
          {deployments.map((d) => (
            <li
              key={d.environment}
              className="grid gap-1 rounded-lg border p-3 text-sm"
              aria-label={`Deploy em ${d.environment}`}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 font-medium break-words">{d.environment}</span>
                <DeployState state={d.state} />
              </div>
              <p className="text-muted-foreground">
                <span className="font-mono">{d.sha.slice(0, 7)}</span>
                {d.ref && d.ref !== d.sha ? (
                  <>
                    {" "}
                    em <span className="font-mono break-all">{d.ref}</span>
                  </>
                ) : null}
                {" · "}
                {formatDateTime(d.statusAt)}
              </p>
              {d.url || d.logUrl ? (
                <p className="flex flex-wrap gap-3">
                  {d.url ? (
                    <a
                      href={d.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline-offset-4 hover:underline"
                    >
                      Abrir
                    </a>
                  ) : null}
                  {d.logUrl ? (
                    <a
                      href={d.logUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline-offset-4 hover:underline"
                    >
                      Log
                    </a>
                  ) : null}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function DeployState({ state }: { state: string }) {
  const tone = deployTone(state);
  const Icon = tone === "success" ? CircleCheck : tone === "failure" ? CircleX : CircleDashed;
  const color =
    tone === "success"
      ? "text-emerald-700 dark:text-emerald-300"
      : tone === "failure"
        ? "text-destructive"
        : "text-amber-700 dark:text-amber-300";
  return (
    <span className={`inline-flex items-center gap-1 text-xs ${color}`}>
      <Icon aria-hidden className="size-3.5" />
      {DEPLOY_STATE_LABELS[state] ?? state}
    </span>
  );
}

function PullRequests({ data }: { data: RepoActivity }) {
  return (
    <section aria-labelledby="pulls-heading" className="grid gap-2">
      <h2 id="pulls-heading" className="flex items-center gap-2 text-lg font-medium">
        <GitPullRequest aria-hidden className="size-4" />
        PRs abertos ({data.pulls.length})
      </h2>
      {data.pulls.length === 0 ? (
        <Empty>Nenhum PR aberto.</Empty>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
          {data.pulls.map((pr) => (
            <li key={pr.number} className="grid gap-1 rounded-lg border p-3 text-sm">
              <a
                href={pr.url}
                target="_blank"
                rel="noopener noreferrer"
                className="min-w-0 font-medium break-words underline-offset-4 hover:underline"
              >
                <span className="text-muted-foreground">#{pr.number}</span> {pr.title}
              </a>
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {pr.ci ? <CiBadge ci={pr.ci} /> : <span>sem CI</span>}
                {pr.draft ? <Badge variant="secondary">rascunho</Badge> : null}
                {pr.headRef ? <span className="font-mono break-all">{pr.headRef}</span> : null}
                {pr.authorLogin ? <span>por {pr.authorLogin}</span> : null}
                {pr.cards.map((ref) => {
                  const [key, n] = ref.split("-");
                  return (
                    <Link
                      key={ref}
                      href={`/projects/${key}/tasks/${n}`}
                      className="font-mono text-foreground underline-offset-4 hover:underline"
                    >
                      {ref}
                    </Link>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Commits({ data }: { data: RepoActivity }) {
  const days = groupCommitsByDay(data.commits);
  return (
    <section aria-labelledby="commits-heading" className="grid gap-3">
      <h2 id="commits-heading" className="text-lg font-medium">
        Commits dos últimos {SHOWN_DAYS} dias ({data.commits.length})
      </h2>
      {days.length === 0 ? (
        <Empty>Nenhum commit na branch padrão nos últimos {SHOWN_DAYS} dias.</Empty>
      ) : (
        days.map((day) => (
          <section
            key={day.day}
            aria-labelledby={`day-${day.day}`}
            className="grid grid-cols-[minmax(0,1fr)] gap-1"
          >
            <h3 id={`day-${day.day}`} className="text-sm font-medium first-letter:uppercase">
              {day.label}{" "}
              <span className="font-normal text-muted-foreground">({day.commits.length})</span>
            </h3>
            <ul className="grid grid-cols-[minmax(0,1fr)] gap-1 text-sm">
              {day.commits.map((c) => (
                <li key={c.sha} className="flex min-w-0 items-baseline gap-2">
                  <a
                    href={c.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="shrink-0 font-mono text-xs text-muted-foreground underline-offset-4 hover:underline"
                  >
                    {c.sha.slice(0, 7)}
                  </a>
                  <span className="min-w-0 flex-1 truncate" title={c.message}>
                    {c.message}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {TIME.format(c.committedAt)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </section>
  );
}
