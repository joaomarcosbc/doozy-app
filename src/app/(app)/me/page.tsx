import type { Metadata } from "next";
import Link from "next/link";
import { GitPullRequest } from "lucide-react";
import { Suspense } from "react";

import { QuestionItem } from "@/components/brain/question-item";
import { CiBadge } from "@/components/tasks/ci-badge";
import { ME } from "@/lib/domain";
import { userServiceContext } from "@/server/auth/service-context";
import { listQuestions, type QuestionItem as Question } from "@/server/services/brain-content";
import { listOpenPullRequests } from "@/server/services/github-links";
import { countPendingSuggestions, listSuggestions } from "@/server/services/suggestions";
import { SuggestionList } from "@/components/suggestions/suggestion-list";

export const metadata: Metadata = { title: "Precisa de mim" };

/**
 * "Precisa de mim" (RF-26, PRD 5.10): what waits on João across projects. Today, the brains' open or
 * partial questions whose `Quem` has `J`, and the open PRs linked to cards (T2.8), whose review is
 * his, and the pending suggestions (T3.1).
 */
export default function MePage() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 p-6">
      <div className="grid gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Precisa de mim</h1>
        <p className="text-sm text-muted-foreground">O que espera por você em todos os projetos.</p>
      </div>
      <Suspense fallback={<p className="text-sm text-muted-foreground">Carregando…</p>}>
        <Questions />
      </Suspense>
      <Suspense fallback={null}>
        <PullRequests />
      </Suspense>
      <Suspense fallback={null}>
        <Suggestions />
      </Suspense>
    </main>
  );
}

/**
 * The pending suggestions (T3.1, RF-41), newest first (the first 100; the count is all of them):
 * accept, edit and accept, or dismiss.
 */
async function Suggestions() {
  const svc = await userServiceContext();
  const pending = await listSuggestions(svc, { state: "pending" });
  const total = await countPendingSuggestions(svc);
  return (
    <section aria-labelledby="me-suggestions" className="grid gap-2">
      <h2 id="me-suggestions" className="text-lg font-medium">
        Sugestões <span className="text-sm text-muted-foreground tabular-nums">({total})</span>
      </h2>
      {total > pending.length ? (
        <p className="text-sm text-muted-foreground">
          Mostrando as {pending.length} mais recentes de {total}.
        </p>
      ) : null}
      <SuggestionList
        items={pending}
        label="Sugestões pendentes"
        showProject
        empty="Nenhuma sugestão esperando você."
      />
    </section>
  );
}

async function Questions() {
  const svc = await userServiceContext();
  const questions = await listQuestions(svc, { waitingOn: ME });
  const groups = byProject(questions);
  return (
    <section aria-labelledby="me-questions" className="grid gap-4">
      <h2 id="me-questions" className="text-lg font-medium">
        Perguntas{" "}
        <span className="text-sm text-muted-foreground tabular-nums">({questions.length})</span>
      </h2>
      {groups.length === 0 ? (
        <Empty>Nenhuma pergunta dos brains esperando você.</Empty>
      ) : (
        groups.map(({ project, items }) => {
          const id = `me-questions-${project.key}`;
          return (
            <section key={project.id} aria-labelledby={id} className="grid gap-2">
              <h3 id={id} className="flex flex-wrap items-baseline gap-x-2 font-medium">
                <span>
                  {project.icon ? <span aria-hidden>{project.icon} </span> : null}
                  {project.name}
                </span>
                <Link
                  href={`/projects/${project.key}/questions`}
                  className="font-mono text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  {project.key}
                </Link>
              </h3>
              <ul className="grid gap-2">
                {items.map((q) => (
                  <QuestionItem key={q.id} question={q} showGroup />
                ))}
              </ul>
            </section>
          );
        })
      )}
    </section>
  );
}

async function PullRequests() {
  const svc = await userServiceContext();
  const prs = await listOpenPullRequests(svc);
  return (
    <section aria-labelledby="me-prs" className="grid gap-2">
      <h2 id="me-prs" className="text-lg font-medium">
        PRs esperando revisão{" "}
        <span className="text-sm text-muted-foreground tabular-nums">({prs.length})</span>
      </h2>
      {prs.length === 0 ? (
        <Empty>Nenhum PR aberto ligado a um cartão.</Empty>
      ) : (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
          {prs.map((pr) => (
            <li key={`${pr.repo}#${pr.number}`} className="grid gap-1 rounded-lg border p-3">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <GitPullRequest aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <a
                  href={pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 font-medium break-words underline-offset-4 hover:underline"
                >
                  {pr.title ?? `#${pr.number}`}
                </a>
                {pr.ci ? <CiBadge ci={pr.ci} /> : null}
              </div>
              <p className="text-xs break-words text-muted-foreground">
                {pr.repo} #{pr.number} ·{" "}
                {pr.cards.map((c, i) => (
                  <span key={c.ref}>
                    {i > 0 ? ", " : null}
                    <Link
                      href={`/projects/${c.projectKey}/tasks/${c.ref.split("-").at(-1)}`}
                      className="font-mono underline-offset-4 hover:text-foreground hover:underline"
                      title={c.title}
                    >
                      {c.ref}
                    </Link>
                  </span>
                ))}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">
      {children}
    </p>
  );
}

/** The service already sorts by project: consecutive runs are the groups. */
function byProject(questions: Question[]) {
  const groups: Array<{ project: Question["project"]; items: Question[] }> = [];
  for (const q of questions) {
    const last = groups.at(-1);
    if (last && last.project.id === q.project.id) last.items.push(q);
    else groups.push({ project: q.project, items: [q] });
  }
  return groups;
}
