"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { formValues, type FormState } from "@/lib/form-state";
import { importCounts } from "@/lib/plan";
import type { ProjectLinkInput } from "@/lib/schemas/project";
import { userServiceContext } from "@/server/auth/service-context";
import { saveProjectLink } from "@/server/github/brain-files";
import { runBrainHealthNow } from "@/server/github/brain-health";
import { importPlanFromGitHub } from "@/server/github/brain-import";
import { createBrain } from "@/server/github/brain-skeleton";
import { syncRepoActivity } from "@/server/github/repo-sync";
import { DomainError } from "@/server/services/errors";
import { toFormState } from "@/server/http/form-errors";
import {
  archiveProject,
  createProject,
  setProjectAiEnabled,
  setProjectReviewCommentOnPr,
  unarchiveProject,
  updateProject,
} from "@/server/services/projects";

// Server Actions only parse the form, call a service and translate the result (CLAUDE.md).
// userServiceContext() checks the session in every action, not just on the page.

// Bound arguments travel from the client unencrypted: parse them like any other input.
const boundRef = z.object({ ref: z.uuid(), version: z.int().positive() });
const parseBound = (ref: unknown, version: unknown) => boundRef.parse({ ref, version });

/** Optional text fields: an empty input means "no value". */
const orNull = (value: string | undefined) => (value?.trim() ? value.trim() : null);

function projectFields(values: Record<string, string>) {
  return {
    name: values.name ?? "",
    // The color input always submits a value; the "Sem cor" checkbox clears it.
    color: values.noColor === "on" ? null : orNull(values.color),
    icon: orNull(values.icon),
    description: orNull(values.description),
  };
}

export async function createProjectAction(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const values = formValues(formData);
  let key: string;
  try {
    const project = await createProject(svc, { key: values.key ?? "", ...projectFields(values) });
    key = project.key;
  } catch (error) {
    return { ...toFormState(error), values };
  }
  revalidatePath("/", "layout"); // projects show in the header capture and the Inbox too
  redirect(`/projects/${key}`);
}

export async function updateProjectAction(
  ref: string,
  version: number,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const bound = parseBound(ref, version);
  const values = formValues(formData);
  let key: string;
  try {
    const project = await updateProject(
      svc,
      bound.ref,
      { key: values.key, ...projectFields(values) },
      { expectedVersion: bound.version },
    );
    key = project.key;
  } catch (error) {
    return { ...toFormState(error), values };
  }
  revalidatePath("/", "layout"); // projects show in the header capture and the Inbox too
  // The URL carries the key; after a rename, move to the new one.
  redirect(`/projects/${key}/settings?saved=1`);
}

/** Repos, brain source and paths (T2.2). Saves, then looks for the brain's files on GitHub. */
export async function updateProjectLinkAction(
  ref: string,
  version: number,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const bound = parseBound(ref, version);
  const values = formValues(formData);
  // The schema rejects anything that isn't a source; only the empty choice means "no brain".
  const brainSource = (orNull(values.brainSource) ?? null) as ProjectLinkInput["brainSource"];
  let saved;
  try {
    saved = await saveProjectLink(
      svc,
      bound.ref,
      {
        appRepo: orNull(values.appRepo),
        brainSource,
        brainRepo: brainSource === "github" ? orNull(values.brainRepo) : null,
        planPath: orNull(values.planPath),
        questionsPath: orNull(values.questionsPath),
        decisionsPath: orNull(values.decisionsPath),
        brainLocalPath: orNull(values.brainLocalPath),
        automationEnabled: values.automationEnabled === "on",
      },
      { expectedVersion: bound.version },
    );
  } catch (error) {
    return { ...toFormState(error), values };
  }
  const { project, check, repoSync } = saved;
  // `at` makes every save a new URL, so the form remounts and drops a previous error.
  const query = new URLSearchParams({ saved: "link", at: Date.now().toString(36) });
  if (check.status === "checked") query.set("checked", "1");
  if (check.status === "checked" && check.missing.length > 0) {
    query.set("missing", check.missing.join(","));
  }
  if (check.status === "unavailable") query.set("unchecked", check.reason);
  // The new app repo's activity (T2.9): `synced`, `skipped`, `failed` or why it couldn't.
  if (repoSync) {
    query.set("repo_sync", repoSync.status === "unavailable" ? repoSync.reason : repoSync.status);
  }
  revalidatePath(`/projects/${project.key}`, "layout");
  redirect(`/projects/${project.key}/settings?${query}`);
}

export async function setProjectArchivedAction(
  ref: string,
  version: number,
  archived: boolean,
): Promise<FormState> {
  const svc = await userServiceContext();
  const bound = parseBound(ref, version);
  const archive = z.boolean().parse(archived);
  try {
    await (archive ? archiveProject : unarchiveProject)(svc, bound.ref, {
      expectedVersion: bound.version,
    });
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath("/", "layout"); // projects show in the header capture and the Inbox too
  return { ok: true, message: archive ? "Projeto arquivado." : "Projeto desarquivado." };
}

/** "Permitir análise por IA externa" (RF-40): only João's session changes it. */
export async function setProjectAiEnabledAction(
  ref: string,
  version: number,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const bound = parseBound(ref, version);
  const enabled = formValues(formData).aiEnabled === "on";
  try {
    await setProjectAiEnabled(svc, bound.ref, enabled, { expectedVersion: bound.version });
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath("/", "layout");
  return {
    ok: true,
    message: enabled
      ? "Análise por IA ligada para este projeto."
      : "Análise por IA desligada: nada deste projeto vai para a IA.",
  };
}

/** The reviewer's "comentar também no PR" (T3.6): only João's session changes it. */
export async function setProjectReviewCommentOnPrAction(
  ref: string,
  version: number,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const bound = parseBound(ref, version);
  const enabled = formValues(formData).reviewCommentOnPr === "on";
  try {
    await setProjectReviewCommentOnPr(svc, bound.ref, enabled, { expectedVersion: bound.version });
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath("/", "layout");
  return {
    ok: true,
    message: enabled
      ? "A revisão de critérios também vai comentar nos PRs deste projeto."
      : "A revisão de critérios comenta só no cartão.",
  };
}

const IMPORT_REFUSALS: Record<string, string> = {
  brain_not_github: "Este projeto não tem um brain no GitHub. Salve o vínculo antes.",
  github_not_configured: "A GitHub App não está configurada neste servidor.",
  no_access: "A GitHub App não tem acesso ao repo do brain. Confira a instalação em GitHub.",
  project_archived: "O projeto está arquivado. Desarquive para importar.",
  stale_plan: "Uma importação mais recente acabou de terminar. Nada mudou.",
};

const REPO_SYNC_REFUSALS: Record<string, string> = {
  no_app_repo: "Este projeto não tem repo do app. Vincule um nas configurações.",
  not_configured: "A GitHub App não está configurada neste servidor.",
  no_access: "A GitHub App não tem acesso ao repo do app. Confira a instalação em GitHub.",
};

/** "Sincronizar" on the repo panel (T2.9): reads the app repo's activity on GitHub. */
export async function syncRepoActivityAction(ref: unknown): Promise<FormState> {
  const svc = await userServiceContext();
  const id = z.uuid().parse(ref);
  let message: string;
  try {
    const result = await syncRepoActivity(svc, id);
    if (result.status === "unavailable") {
      return { ok: false, message: REPO_SYNC_REFUSALS[result.reason] };
    }
    if (result.status === "skipped") {
      const minutes = Math.max(1, Math.ceil((result.retryAt.getTime() - Date.now()) / 60_000));
      return {
        ok: true,
        message: `Sincronizado há pouco. Os webhooks mantêm o painel em dia; dá para sincronizar de novo em ${minutes} min.`,
      };
    }
    message =
      `Sincronizado: ${result.commits} ${result.commits === 1 ? "commit" : "commits"}, ` +
      `${result.pulls} ${result.pulls === 1 ? "PR aberto" : "PRs abertos"}` +
      (result.deployments === null
        ? ". Sem acesso aos deploys: dê à GitHub App a permissão Deployments."
        : `, ${result.deployments} ${result.deployments === 1 ? "ambiente" : "ambientes"} de deploy.`);
  } catch (error) {
    if (error instanceof DomainError) return { ...toFormState(error), ok: false };
    console.error("repo activity sync failed", error);
    return { ok: false, message: "Não deu para ler o repo no GitHub. Tente de novo." };
  }
  revalidatePath("/(app)/projects/[key]/repo", "page");
  return { ok: true, message };
}

/**
 * "Rodar agora" on the health panel (T3.2): reads the brain's files and the repo's branches on
 * GitHub (at most once per 5 minutes), then runs the rules.
 */
export async function runBrainHealthAction(ref: unknown): Promise<FormState> {
  const svc = await userServiceContext();
  let message: string;
  try {
    const id = z.uuid().parse(ref);
    const result = await runBrainHealthNow(svc, id);
    if (!result.run) {
      return { ok: false, message: "Vincule um brain ou um repo do app para ver a saúde." };
    }
    const failed = result.collected
      ? Object.values(result.collected).some((p) => p === "failed")
      : false;
    const created = result.run.suggestionsCreated;
    message =
      `Verificado: ${result.run.errors} ${result.run.errors === 1 ? "regra com erro" : "regras com erro"}, ` +
      `${result.run.warnings} com aviso` +
      (created > 0 ? `, ${created} ${created === 1 ? "sugestão nova" : "sugestões novas"}.` : ".") +
      (result.retryAt ? " O GitHub foi lido há pouco; as regras usaram essa leitura." : "") +
      (failed ? " Não deu para ler parte do GitHub; essa parte ficou como estava." : "");
  } catch (error) {
    if (error instanceof DomainError) return { ...toFormState(error), ok: false };
    console.error("brain health run failed", error);
    return { ok: false, message: "Não deu para verificar a saúde. Tente de novo." };
  }
  revalidatePath("/(app)/projects/[key]/health", "page");
  return { ok: true, message };
}

/** "Importar plano" / "Reimportar" (T2.4): reads the plan on GitHub and imports it. */
export async function importPlanAction(ref: unknown): Promise<FormState> {
  const svc = await userServiceContext();
  const id = z.uuid().parse(ref);
  let message: string;
  try {
    const result = await importPlanFromGitHub(svc, id);
    const warnings = result.warnings.length;
    const extra = [
      result.questionCount !== null
        ? `${result.questionCount} ${result.questionCount === 1 ? "pergunta" : "perguntas"}`
        : null,
      result.decisionCount !== null
        ? `${result.decisionCount} ${result.decisionCount === 1 ? "decisão" : "decisões"}`
        : null,
    ].filter(Boolean);
    message =
      `Plano importado: ${importCounts(result)}` +
      (extra.length > 0 ? `; ${extra.join(", ")}` : "") +
      (warnings > 0 ? `; ${warnings} ${warnings === 1 ? "aviso" : "avisos"}.` : ".");
  } catch (error) {
    if (error instanceof DomainError) {
      const reason = error.details.reason as string | undefined;
      if (reason && IMPORT_REFUSALS[reason]) return { ok: false, message: IMPORT_REFUSALS[reason] };
      if (error.code === "validation_failed") {
        const issues = (error.details.issues ?? []) as Array<{ message: string }>;
        return {
          ok: false,
          message: `O plano não foi importado: ${issues.map((i) => i.message).join(" ")}`,
        };
      }
      return { ...toFormState(error), ok: false };
    }
    console.error("plan import failed", error);
    return { ok: false, message: "Não deu para ler o plano no GitHub. Tente de novo." };
  }
  revalidatePath("/", "layout");
  return { ok: true, message };
}

const CREATE_BRAIN_REFUSALS: Record<string, string> = {
  github_not_configured: "A GitHub App não está configurada neste servidor.",
  no_access: "A GitHub App não tem acesso a esse repo. Confira a instalação em GitHub.",
  brain_linked: "Este projeto já tem um brain vinculado.",
  project_archived: "O projeto está arquivado. Desarquive para criar o brain.",
  app_repo: "Esse é o repo do app do projeto. Escolha um repo vazio só para o brain.",
  repo_in_use:
    "Esse repo já é repo de app ou de brain de um projeto. Escolha um repo vazio só para o brain.",
  not_empty:
    "Esse repo não está vazio: só vale um repo novo (no máximo README, LICENSE, .gitignore e .github/). Nada foi vinculado.",
  foreign_branch:
    "Esse repo já tem uma branch doozy/brain-skeleton (ou um PR dela) que não é o esqueleto deste projeto. Apague a branch no GitHub ou escolha outro repo.",
  no_write_permission:
    "A GitHub App só lê esse repo. Dê a ela escrita em Contents e Pull requests (veja o passo a passo abaixo) e tente de novo. Nada foi vinculado.",
};

/** "Criar brain" (T3.7): opens the skeleton's PR on the chosen repo and links the project to it. */
export async function createBrainAction(
  ref: unknown,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const id = z.uuid().parse(ref);
  const values = formValues(formData);
  let key: string;
  try {
    const result = await createBrain(svc, id, { repo: values.repo ?? "" });
    key = result.project.key;
  } catch (error) {
    if (error instanceof DomainError) {
      const reason = error.details.reason as string | undefined;
      const found = (error.details.found ?? []) as string[];
      if (reason === "has_brain") {
        return {
          ok: false,
          values,
          message: `Esse repo já tem arquivos de brain (${found.join(", ")}). Escolha um repo vazio ou vincule esse no formulário acima.`,
        };
      }
      if (reason === "not_empty" && found.length > 0) {
        return {
          ok: false,
          values,
          message: `Esse repo não está vazio (${found.join(", ")}…): só vale um repo novo, no máximo com README, LICENSE, .gitignore e .github/. Nada foi vinculado.`,
        };
      }
      if (reason && CREATE_BRAIN_REFUSALS[reason]) {
        return { ok: false, values, message: CREATE_BRAIN_REFUSALS[reason] };
      }
      return { ...toFormState(error), ok: false, values };
    }
    console.error("brain skeleton failed", error);
    return {
      ok: false,
      values,
      message: "Não deu para criar o brain no GitHub. Tente de novo: um PR aberto é reaproveitado.",
    };
  }
  revalidatePath(`/projects/${key}`, "layout");
  redirect(`/projects/${key}/settings?saved=brain`);
}
