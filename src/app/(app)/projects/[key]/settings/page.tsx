import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { ArchiveProjectButton } from "@/components/projects/archive-project-button";
import { ProjectForm } from "@/components/projects/project-form";

import { setProjectArchivedAction, updateProjectAction } from "../../actions";
import { loadProject } from "../load";

export const metadata: Metadata = { title: "Configurações do projeto" };

export default function ProjectSettingsPage({
  params,
  searchParams,
}: PageProps<"/projects/[key]/settings">) {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 p-6">
      <Suspense fallback={<div className="h-10 w-64 animate-pulse rounded bg-muted/40" />}>
        <Settings params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Settings({ params, searchParams }: PageProps<"/projects/[key]/settings">) {
  const { project } = await loadProject((await params).key, "/settings");
  const saved = (await searchParams).saved === "1";
  const archived = project.archivedAt !== null;
  return (
    <>
      <div>
        <Link
          href={`/projects/${project.key}`}
          className="text-sm text-muted-foreground hover:text-foreground"
        >
          ← {project.name}
        </Link>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">Configurações</h1>
      </div>
      {/* Keyed by the saved values: saving remounts the form with them, while archiving (which
          also bumps the version) leaves unsaved edits alone. */}
      <ProjectForm
        key={JSON.stringify([
          project.key,
          project.name,
          project.color,
          project.icon,
          project.description,
        ])}
        notice={saved ? "Alterações salvas." : undefined}
        action={updateProjectAction.bind(null, project.id, project.version)}
        initial={project}
        submitLabel="Salvar"
      />
      <section className="grid max-w-xl gap-3 border-t pt-6">
        <h2 className="font-medium">{archived ? "Projeto arquivado" : "Arquivar"}</h2>
        <p className="text-sm text-muted-foreground">
          {archived
            ? "Ele não aparece nas listas, mas continua acessível por este endereço e pela API."
            : "Tira o projeto das listas. Ele continua acessível por URL e pela API, e dá para desarquivar."}
        </p>
        <ArchiveProjectButton
          archived={archived}
          action={setProjectArchivedAction.bind(null, project.id, project.version, !archived)}
        />
      </section>
    </>
  );
}
