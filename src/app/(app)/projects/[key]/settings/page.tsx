import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { AiToggleForm } from "@/components/projects/ai-toggle-form";
import { ArchiveProjectButton } from "@/components/projects/archive-project-button";
import { CreateBrainForm } from "@/components/projects/create-brain-form";
import { ProjectForm } from "@/components/projects/project-form";
import { ImportPlanButton } from "@/components/projects/import-plan-button";
import { ProjectLinkForm } from "@/components/projects/project-link-form";
import { formatDateTime } from "@/lib/dates";
import { importCounts } from "@/lib/plan";
import { aiStatus } from "@/server/ai";
import { BRAIN_PATH_FIELDS, type BrainPathField } from "@/server/github/brain-files";
import { githubAppCredentials } from "@/server/github/config";
import {
  lastBrainCreation,
  listBrainSkeletonRepos,
  type BrainCreation,
} from "@/server/services/brain-skeleton";
import { listInstalledRepos } from "@/server/services/github";
import { lastPlanImport, type PlanImport } from "@/server/services/plan-import";
import { LINK_FIELDS } from "@/server/services/project-link";
import type { Project } from "@/server/services/projects";

import {
  createBrainAction,
  importPlanAction,
  setProjectAiEnabledAction,
  setProjectReviewCommentOnPrAction,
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
  const lastImport = await lastPlanImport(svc, project.id);
  // "Criar brain" (T3.7): its PR is shown until the merged plan is imported.
  const created = project.brainRepo ? await lastBrainCreation(svc, project.id) : null;
  const creation =
    created && created.repo.toLowerCase() === project.brainRepo?.toLowerCase() ? created : null;
  const archived = project.archivedAt !== null;
  const ai = aiStatus();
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
        {creation && !lastImport ? <BrainCreated project={project} creation={creation} /> : null}
        <ProjectLinkForm
          // Remounts after each save (`at`) or when the saved link changes, not when an edit
          // elsewhere on the page bumps the version.
          key={JSON.stringify([LINK_FIELDS.map((f) => project[f]), query.at])}
          action={updateProjectLinkAction.bind(null, project.id, project.version)}
          initial={project}
          repos={repos}
        />
        {!archived && !project.brainSource ? (
          <CreateBrain project={project} choices={await listBrainSkeletonRepos(svc)} />
        ) : null}
      </section>
      <section className="grid max-w-xl gap-3 border-t pt-6" aria-labelledby="plan-heading">
        <h2 id="plan-heading" className="font-medium">
          Plano de implementação
        </h2>
        <PlanImportStatus project={project} last={lastImport} />
        {!archived && project.brainSource === "github" && project.brainRepo && project.planPath ? (
          <ImportPlanButton
            label={lastImport ? "Reimportar" : "Importar plano"}
            action={importPlanAction.bind(null, project.id)}
          />
        ) : null}
      </section>
      <section id="ai" className="grid max-w-xl gap-3 border-t pt-6" aria-labelledby="ai-heading">
        <h2 id="ai-heading" className="font-medium">
          IA
        </h2>
        <AiToggleForm
          enabled={project.aiEnabled}
          action={setProjectAiEnabledAction.bind(null, project.id, project.version)}
        />
        <AiToggleForm
          enabled={project.reviewCommentOnPr}
          action={setProjectReviewCommentOnPrAction.bind(null, project.id, project.version)}
          text={{
            name: "reviewCommentOnPr",
            label: "Revisão de critérios também comenta no PR",
            hint: "A revisão de critérios (IA) sempre comenta no cartão. Ligado, comenta também no PR do GitHub; exige a permissão Pull requests: Read and write na GitHub App (docs/github-app.md). Sem ela, fica só no cartão, com um aviso.",
            submit: "Salvar opção do PR",
          }}
        />
        <p className="text-sm text-muted-foreground">
          {ai.configured
            ? "A IA só sugere: nada muda sem você aceitar."
            : "A IA não está configurada neste servidor (falta ANTHROPIC_API_KEY): por enquanto nada é enviado."}{" "}
          <Link href="/settings/ai" className="underline">
            Uso e teto de gasto
          </Link>
          .
        </p>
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

/**
 * "Criar brain" (T3.7), on a project without a brain. Never calls GitHub while rendering: the repos
 * come from the stored installations (minus every project's app and brain repos), and whether one
 * is empty is checked on submit.
 */
function CreateBrain({ project, choices }: { project: Project; choices: string[] }) {
  return (
    <section
      className="grid max-w-xl gap-3 rounded-lg border p-4"
      aria-labelledby="create-brain-heading"
    >
      <div className="grid gap-1">
        <h3 id="create-brain-heading" className="text-sm font-medium">
          Criar brain
        </h3>
        <p className="text-sm text-muted-foreground">
          Sem brain ainda? O Doozy monta o esqueleto no padrão brain + app e abre um PR num repo
          vazio do GitHub.
        </p>
      </div>
      {!githubAppCredentials() ? (
        <p className="text-sm text-muted-foreground">
          A GitHub App não está configurada neste servidor, então não dá para criar o brain daqui.
        </p>
      ) : choices.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nenhum repo disponível: todos os que a GitHub App lê já são repo de app ou de brain de
          algum projeto. Crie um repo vazio no GitHub, confira em{" "}
          <Link href="/settings/github" className="underline underline-offset-2">
            GitHub
          </Link>{" "}
          que ele aparece e volte aqui. Se ele está mesmo vazio, o Doozy confere ao criar.
        </p>
      ) : (
        <CreateBrainForm action={createBrainAction.bind(null, project.id)} repos={choices} />
      )}
    </section>
  );
}

/** The brain "Criar brain" made, while its PR waits for the merge (no plan imported yet). */
function BrainCreated({ project, creation }: { project: Project; creation: BrainCreation }) {
  return (
    <div role="status" className="grid max-w-xl gap-1 rounded-lg border p-3 text-sm">
      <p className="font-medium">Brain criado em {creation.repo}.</p>
      <p className="text-muted-foreground">
        O esqueleto está no{" "}
        <a
          href={creation.url}
          className="underline underline-offset-2"
          target="_blank"
          rel="noreferrer"
        >
          PR #{creation.number}
        </a>
        , e o projeto já está vinculado a ele. Depois do merge, o push na branch padrão importa o
        plano, as perguntas e as decisões de {project.key}.
      </p>
    </div>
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

/** Why the repo sync after saving a new app repo (T2.9) didn't happen. */
const UNSYNCED: Record<string, string> = {
  not_configured: "a GitHub App não está configurada neste servidor",
  no_access: "a GitHub App não tem acesso ao repo",
  failed: "o GitHub não respondeu",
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
  const repoSync = one(query.repo_sync);
  const repoSynced = repoSync === "synced" || repoSync === "skipped";
  const repoUnsynced = repoSync && !repoSynced ? (UNSYNCED[repoSync] ?? UNSYNCED.failed) : null;
  const panel = (
    <Link href={`/projects/${project.key}/repo`} className="underline">
      painel do repo
    </Link>
  );
  if (missing.length === 0 && !unchecked && !repoUnsynced) {
    return (
      <p role="status" className="max-w-xl text-sm text-muted-foreground">
        Vínculo salvo.
        {one(query.checked) === "1" ? " Os arquivos do brain estão na branch padrão." : ""}
        {repoSynced ? <> A atividade do repo do app está no {panel}.</> : null}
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
      {repoUnsynced ? (
        <p>
          Não deu para ler a atividade do repo do app: {repoUnsynced}. Tente “Sincronizar” no{" "}
          {panel}.
        </p>
      ) : null}
    </div>
  );
}

/** What the last import did, and how the plan gets here (T2.4). */
function PlanImportStatus({ project, last }: { project: Project; last: PlanImport | null }) {
  const how =
    project.brainSource === "github"
      ? "Cada push na branch padrão do brain que mexe no plano, nas perguntas ou nas decisões reimporta sozinho. O botão lê os três agora."
      : project.brainSource === "upload"
        ? `Envie o plano (e, se quiser, as perguntas e as decisões) pela CLI (doozy sync-brain) ou pela API: POST /api/v1/projects/${project.key}/brain-sync.`
        : "Vincule um brain acima para importar o plano.";
  return (
    <div className="grid gap-2 text-sm">
      <p className="text-muted-foreground">
        Cada tarefa do plano vira um cartão. Reimportar atualiza o texto e nunca mexe em status,
        coluna, ordem, etiquetas, comentários ou checklist. As perguntas e as decisões do brain vêm
        junto, quando o caminho delas está definido. {how}
      </p>
      {last ? (
        <div className="grid gap-1 rounded-lg border p-3">
          <p>
            Última importação em {formatDateTime(last.createdAt)}, por {last.actorName}
            {last.commitSha ? (
              <>
                {" "}
                (commit <code className="font-mono">{last.commitSha.slice(0, 7)}</code>)
              </>
            ) : null}
            .
          </p>
          <p className="text-muted-foreground">{importCounts(last)}.</p>
          {last.questionCount !== null || last.decisionCount !== null ? (
            <p className="text-muted-foreground">
              {last.questionCount !== null ? (
                <Link href={`/projects/${project.key}/questions`} className="underline">
                  {last.questionCount} {last.questionCount === 1 ? "pergunta" : "perguntas"}
                </Link>
              ) : (
                "Perguntas não lidas"
              )}
              {" · "}
              {last.decisionCount !== null ? (
                <Link href={`/projects/${project.key}/decisions`} className="underline">
                  {last.decisionCount} {last.decisionCount === 1 ? "decisão" : "decisões"}
                </Link>
              ) : (
                "decisões não lidas"
              )}
              .
            </p>
          ) : null}
          {last.warnings.length > 0 ? (
            <details>
              <summary className="cursor-pointer">
                {last.warnings.length} {last.warnings.length === 1 ? "aviso" : "avisos"} da
                importação
              </summary>
              <ul className="mt-2 grid gap-1 pl-4 text-muted-foreground">
                {last.warnings.map((w, i) => (
                  <li key={i} className="break-words">
                    {/* Line 0: a warning about the whole plan (a dependency cycle), not one line. */}
                    {w.file === "questions"
                      ? "Perguntas, "
                      : w.file === "decisions"
                        ? "Decisões, "
                        : ""}
                    {w.line > 0 ? `linha ${w.line}` : "plano"}
                    {w.ref ? ` (${w.ref})` : ""}: {w.message}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : (
        <p className="text-muted-foreground">Nenhuma importação ainda.</p>
      )}
    </div>
  );
}
