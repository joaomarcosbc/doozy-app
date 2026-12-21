import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { ArchiveProjectButton } from "@/components/projects/archive-project-button";
import { ProjectForm } from "@/components/projects/project-form";
import { ProjectLinkForm } from "@/components/projects/project-link-form";
import { BRAIN_PATH_FIELDS, type BrainPathField } from "@/server/github/brain-files";
import { listInstalledRepos } from "@/server/services/github";
import { LINK_FIELDS } from "@/server/services/project-link";
import type { Project } from "@/server/services/projects";

import {
  setProjectArchivedAction,
  updateProjectAction,
  updateProjectLinkAction,
} from "../../actions";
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
  const { svc, project } = await loadProject((await params).key, "/settings");
  const query = await searchParams;
  const saved = query.saved === "1";
  const repos = [...(await listInstalledRepos(svc)).values()].map((r) => r.fullName).sort();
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
      <section className="grid gap-4 border-t pt-6" aria-labelledby="link-heading">
        <div className="grid max-w-xl gap-1">
          <h2 id="link-heading" className="font-medium">
            Repositórios e brain
          </h2>
          <p className="text-sm text-muted-foreground">
            O repo do app liga o projeto aos PRs e ao CI. O brain traz o plano, as perguntas e as
            decisões. Um brain pode servir vários projetos, cada um com o seu plano.
          </p>
        </div>
        {query.saved === "link" ? <LinkCheck project={project} query={query} /> : null}
        <ProjectLinkForm
          // Remounts after each save (`at`) or when the saved link changes, not when an edit
          // elsewhere on the page bumps the version.
          key={JSON.stringify([LINK_FIELDS.map((f) => project[f]), query.at])}
          action={updateProjectLinkAction.bind(null, project.id, project.version)}
          initial={project}
          repos={repos}
        />
      </section>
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

const PATH_LABELS: Record<BrainPathField, string> = {
  planPath: "Plano",
  questionsPath: "Perguntas",
  decisionsPath: "Decisões",
};

const UNCHECKED: Record<string, string> = {
  not_configured: "a GitHub App não está configurada neste servidor",
  no_access: "a GitHub App não tem mais acesso ao repo do brain",
  error: "o GitHub não respondeu",
};

/** After saving the link: what the check on the brain's default branch found (T2.2). */
function LinkCheck({
  project,
  query,
}: {
  project: Project;
  query: Record<string, string | string[] | undefined>;
}) {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const listed = new Set((one(query.missing) ?? "").split(","));
  const missing = BRAIN_PATH_FIELDS.filter((f) => listed.has(f) && project[f]);
  const unchecked = UNCHECKED[one(query.unchecked) ?? ""];
  if (missing.length === 0 && !unchecked) {
    return (
      <p role="status" className="max-w-xl text-sm text-muted-foreground">
        Vínculo salvo.
        {one(query.checked) === "1" ? " Os arquivos do brain estão na branch padrão." : ""}
      </p>
    );
  }
  return (
    <div
      role="status"
      className="grid max-w-xl gap-1 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-sm"
    >
      <p className="font-medium">Vínculo salvo, com avisos:</p>
      {missing.length > 0 ? (
        <>
          <p>Não encontrei na branch padrão de {project.brainRepo}:</p>
          <ul className="list-disc pl-5">
            {missing.map((f) => (
              <li key={f}>
                {PATH_LABELS[f]}: <code className="font-mono break-all">{project[f]}</code>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {unchecked ? <p>Não deu para conferir os arquivos: {unchecked}.</p> : null}
    </div>
  );
}
