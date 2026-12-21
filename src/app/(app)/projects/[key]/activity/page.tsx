import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { ActivityList } from "@/components/activity/activity-list";
import { todayISO } from "@/lib/dates";
import { listProjectActivity } from "@/server/services/activity";
import { DomainError } from "@/server/services/errors";

import { loadProject } from "../load";

export const metadata: Metadata = { title: "Atividade do projeto" };

/** The project's history (RF-15): every change to it, its columns and its cards. */
export default function ProjectActivityPage({
  params,
  searchParams,
}: PageProps<"/projects/[key]/activity">) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <Activity params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Activity({ params, searchParams }: PageProps<"/projects/[key]/activity">) {
  const { svc, project } = await loadProject((await params).key, "/activity");
  const raw = (await searchParams).cursor;
  const cursor = typeof raw === "string" && raw ? raw : undefined;
  let page;
  try {
    page = await listProjectActivity(svc, project.id, { cursor, limit: 50 });
  } catch (error) {
    // A mangled cursor in the URL: start from the newest.
    if (!(error instanceof DomainError && error.code === "validation_failed")) throw error;
    page = await listProjectActivity(svc, project.id, { limit: 50 });
  }
  const base = `/projects/${project.key}/activity`;
  return (
    <>
      <div>
        <Link
          href={`/projects/${project.key}`}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          ← {project.name}
        </Link>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">Atividade</h1>
      </div>
      <ActivityList
        items={page.items}
        label={`Atividade de ${project.name}`}
        showTask
        today={todayISO()}
      />
      <nav aria-label="Páginas" className="flex gap-4 text-sm">
        {cursor ? (
          <Link href={base} className="underline">
            Mais recentes
          </Link>
        ) : null}
        {page.nextCursor ? (
          <Link href={`${base}?cursor=${page.nextCursor}`} className="underline">
            Mais antigos
          </Link>
        ) : null}
      </nav>
    </>
  );
}
