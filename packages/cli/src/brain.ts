import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import type { ApiClient } from "./client.ts";
import { CliError } from "./config.ts";
import type { PlanImport, Project } from "./types.ts";

/** `~/dev/x/brain` → `/Users/joao/dev/x/brain`. */
export function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/** Is `path` the folder `dir` or inside it? */
export function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The brain files besides the plan that `brain-sync` may take (PRD RF-22a: questions and
 * decisions). Each is sent only when the project has its path set and the API's OpenAPI
 * document lists the field, so the CLI works with an API that takes only the plan.
 */
export const EXTRA_FILES = [
  { field: "questions", pathField: "questions_path" },
  { field: "decisions", pathField: "decisions_path" },
] as const;

const SYNC_PATH = "/api/v1/projects/{key}/brain-sync";

type Schema = { $ref?: string; properties?: Record<string, unknown> };

/** The body fields `brain-sync` accepts, read from the API's OpenAPI document. */
export async function brainSyncFields(client: ApiClient): Promise<Set<string>> {
  const doc = await client.request<{
    paths?: Record<
      string,
      { post?: { requestBody?: { content?: Record<string, { schema?: Schema }> } } }
    >;
    components?: { schemas?: Record<string, Schema> };
  }>("GET", "/openapi.json", { auth: false });
  let schema = doc.paths?.[SYNC_PATH]?.post?.requestBody?.content?.["application/json"]?.schema;
  const name = schema?.$ref?.replace("#/components/schemas/", "");
  if (name) schema = doc.components?.schemas?.[name];
  return new Set(Object.keys(schema?.properties ?? {}));
}

function git(dir: string, args: string[]): Promise<string> {
  return new Promise((ok, fail) =>
    execFile("git", ["-C", dir, ...args], { timeout: 5_000 }, (error, stdout) =>
      error ? fail(error) : ok(stdout),
    ),
  );
}

/**
 * The brain's commit, when the files sent are exactly as committed there; null otherwise (not a
 * git repo, no git, or local changes to one of the files).
 */
export async function commitOf(dir: string, files: string[]): Promise<string | null> {
  try {
    const sha = (await git(dir, ["rev-parse", "HEAD"])).trim();
    const dirty = await git(dir, ["status", "--porcelain", "--", ...files]);
    return /^[0-9a-f]{7,64}$/.test(sha) && dirty.trim() === "" ? sha : null;
  } catch {
    return null;
  }
}

async function readBrainFile(dir: string, path: string): Promise<string | null> {
  // The server validates the paths; refuse anything outside the brain anyway.
  if (!isInside(resolve(dir, path), dir)) {
    throw new CliError(`O caminho ${path} sai da pasta do brain.`);
  }
  try {
    return await readFile(resolve(dir, path), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CliError(`Não foi possível ler ${resolve(dir, path)}.`);
  }
}

export type SyncResult = { project: Project; file: string; result: PlanImport; warnings: string[] };

/** Reads the plan (and the other brain files the API takes) from the local folder and sends them. */
export async function syncBrain(
  client: ApiClient,
  project: Project,
  options: { dir?: string; home: string; cwd: string },
): Promise<SyncResult> {
  if (project.brain_source === "github") {
    throw new CliError(
      `O brain de ${project.key} está no GitHub: o plano vem de lá a cada push (ou pelo botão em Configurações do projeto).`,
    );
  }
  if (project.brain_source !== "upload") {
    throw new CliError(
      `${project.key} não tem fonte do brain. Escolha "upload" em Configurações do projeto para sincronizar pela CLI.`,
      2,
    );
  }
  const base = options.dir ?? project.brain_local_path;
  if (!base) {
    throw new CliError(
      `${project.key} não tem a pasta local do brain. Preencha "Caminho local" em Configurações do projeto ou use --dir.`,
      2,
    );
  }
  if (!project.plan_path) {
    throw new CliError(
      `${project.key} não tem o caminho do plano. Preencha em Configurações do projeto.`,
      2,
    );
  }
  const dir = resolve(options.cwd, expandHome(base, options.home));
  const plan = await readBrainFile(dir, project.plan_path);
  if (plan === null) throw new CliError(`O plano não está em ${resolve(dir, project.plan_path)}.`);

  const body: Record<string, string | null> = { plan };
  const sent = [project.plan_path];
  const warnings: string[] = [];
  const wanted = EXTRA_FILES.filter((f) => project[f.pathField]);
  if (wanted.length > 0) {
    const accepted = await brainSyncFields(client);
    for (const { field, pathField } of wanted) {
      if (!accepted.has(field)) continue;
      const path = project[pathField]!;
      const text = await readBrainFile(dir, path);
      if (text === null) {
        warnings.push(`${resolve(dir, path)} não existe; enviado sem ele.`);
        continue;
      }
      body[field] = text;
      sent.push(path);
    }
  }
  body.commit_sha = await commitOf(dir, sent);

  const result = await client.request<PlanImport>(
    "POST",
    `/projects/${encodeURIComponent(project.key)}/brain-sync`,
    { body },
  );
  return { project, file: resolve(dir, project.plan_path), result, warnings };
}
