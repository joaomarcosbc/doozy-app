import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { QuestionItem } from "@/components/brain/question-item";
import { ME } from "@/lib/domain";
import { userServiceContext } from "@/server/auth/service-context";
import { listQuestions, type QuestionItem as Question } from "@/server/services/brain-content";

export const metadata: Metadata = { title: "Precisa de mim" };

/**
 * "Precisa de mim" (RF-26, PRD 5.10): what waits on João across projects. Today, the brains' open or
 * partial questions whose `Quem` has `J`. PRs waiting for his review (T2.8) and the AI's suggestions
 * (Phase 3) get their own sections here when they exist.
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
      {/* T2.8: PRs whose review is João's. */}
      <section aria-labelledby="me-prs" className="grid gap-2">
        <h2 id="me-prs" className="text-lg font-medium">
          PRs esperando revisão
        </h2>
        <Empty>Ainda não: os PRs aparecem aqui quando a ligação com o GitHub chegar.</Empty>
      </section>
      {/* Phase 3: the AI's suggestions waiting to be accepted or dismissed. */}
      <section aria-labelledby="me-suggestions" className="grid gap-2">
        <h2 id="me-suggestions" className="text-lg font-medium">
          Sugestões
        </h2>
        <Empty>Ainda não: as sugestões da IA aparecem aqui quando chegarem.</Empty>
      </section>
    </main>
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
