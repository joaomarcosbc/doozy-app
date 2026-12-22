import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { BrainReadNote } from "@/components/brain/brain-read-note";
import { QuestionItem } from "@/components/brain/question-item";
import {
  listQuestions,
  lastBrainRead,
  type QuestionItem as Question,
} from "@/server/services/brain-content";

import { loadProject } from "../load";

export const metadata: Metadata = { title: "Perguntas do projeto" };

/** The project's brain questions (RF-26, PRD 5.10), grouped by their `##` heading. Read-only. */
export default function ProjectQuestionsPage({
  params,
  searchParams,
}: PageProps<"/projects/[key]/questions">) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <Questions params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Questions({ params, searchParams }: PageProps<"/projects/[key]/questions">) {
  const { svc, project } = await loadProject((await params).key, "/questions");
  const showAll = (await searchParams).state === "all";
  const all = await listQuestions(svc, { project: project.id, state: "all" });
  const read = await lastBrainRead(svc, project.id, "questions");
  const unanswered = all.filter((q) => q.state !== "answered");
  const shown = showAll ? all : unanswered;
  const base = `/projects/${project.key}/questions`;

  return (
    <>
      <div className="grid gap-1">
        <Link
          href={`/projects/${project.key}`}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          ← {project.name}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Perguntas</h1>
        <BrainReadNote
          project={project}
          path={project.questionsPath}
          read={read}
          what="perguntas"
        />
      </div>
      {all.length > 0 ? (
        <nav aria-label="Filtro das perguntas" className="flex flex-wrap gap-2 text-sm">
          <FilterLink href={base} active={!showAll}>
            Sem resposta ({unanswered.length})
          </FilterLink>
          <FilterLink href={`${base}?state=all`} active={showAll}>
            Todas ({all.length})
          </FilterLink>
        </nav>
      ) : null}
      {all.length > 0 && shown.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          Todas as perguntas já têm resposta.
        </p>
      ) : null}
      {groupBy(shown).map(([group, items], i) => {
        const id = `questions-group-${i}`;
        return (
          <section key={id} aria-labelledby={id} className="grid gap-2">
            <h2 id={id} className="text-lg font-medium">
              {group ?? "Sem grupo"}
            </h2>
            <ul className="grid gap-2">
              {items.map((q) => (
                <QuestionItem key={q.id} question={q} anchor />
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}

function FilterLink({
  href,
  active,
  children,
}: {
  href: string;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`rounded-full border px-3 py-1 ${active ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}
    >
      {children}
    </Link>
  );
}

/** Consecutive questions with the same group, in file order. */
function groupBy(questions: Question[]): Array<[string | null, Question[]]> {
  const groups: Array<[string | null, Question[]]> = [];
  for (const q of questions) {
    const last = groups.at(-1);
    if (last && last[0] === q.groupTitle) last[1].push(q);
    else groups.push([q.groupTitle, [q]]);
  }
  return groups;
}
