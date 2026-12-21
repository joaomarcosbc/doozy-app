import { Plus } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { ProjectCard } from "@/components/projects/project-card";
import { buttonVariants } from "@/components/ui/button";
import { userServiceContext } from "@/server/auth/service-context";
import { listProjects } from "@/server/services/projects";

export const metadata: Metadata = { title: "Projetos" };

export default function ProjectsPage({ searchParams }: PageProps<"/projects">) {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 p-6">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">Projetos</h1>
        <Link href="/projects/new" className={buttonVariants()}>
          <Plus aria-hidden />
          Novo projeto
        </Link>
      </div>
      <Suspense fallback={<ListSkeleton />}>
        <ProjectList searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function ProjectList({ searchParams }: Pick<PageProps<"/projects">, "searchParams">) {
  const svc = await userServiceContext();
  const archived = (await searchParams).archived === "1";
  const projects = await listProjects(svc, { archived });

  return (
    <>
      <nav aria-label="Filtro" className="flex gap-4 text-sm">
        <Link
          href="/projects"
          aria-current={archived ? undefined : "page"}
          className="text-muted-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground"
        >
          Ativos
        </Link>
        <Link
          href="/projects?archived=1"
          aria-current={archived ? "page" : undefined}
          className="text-muted-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground"
        >
          Arquivados
        </Link>
      </nav>
      {projects.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-muted-foreground">
          {archived ? "Nenhum projeto arquivado." : "Nenhum projeto ainda. Crie o primeiro."}
        </p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((project) => (
            <li key={project.id}>
              <ProjectCard project={project} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ListSkeleton() {
  return (
    <ul
      aria-busy="true"
      aria-label="Carregando projetos"
      className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
    >
      {[0, 1, 2].map((i) => (
        <li key={i} className="h-32 animate-pulse rounded-lg border bg-muted/40" />
      ))}
    </ul>
  );
}
