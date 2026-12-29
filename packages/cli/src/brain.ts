import { execFile } from "node:child_process";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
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
  const doc = await client
    .request<{
      paths?: Record<
        string,
        { post?: { requestBody?: { content?: Record<string, { schema?: Schema }> } } }
      >;
      components?: { schemas?: Record<string, Schema> };
    }>("GET", "/openapi.json", { auth: false })
    .catch(() => null);
  // Without the document, send only what every version takes (the plan and its commit).
  if (!doc) return new Set();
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

/** Where ADRs live in the brain pattern. */
export const ADR_DIR = "arquitetura/adr";
/** The start of an ADR is enough for its Status and Data lines; only those are kept. */
const ADR_HEAD_CHARS = 4_000;
const MAX_ADRS = 200;

/**
 * For the brain health rules (T3.2): whether each expected file exists (`AGENTS.md`, `README.md`,
 * the decisions log, the plan) and the start of each ADR. The server keeps only ADR headers.
 */
export async function brainFiles(dir: string, project: Project) {
  const paths = [
    ...new Set(
      ["AGENTS.md", "README.md", project.decisions_path ?? "decisoes.md", project.plan_path].filter(
        (p): p is string => !!p,
      ),
    ),
  ];
  const files = await Promise.all(
    paths.map(async (path) => ({
      path,
      exists: isInside(resolve(dir, path), dir) && (await isFile(resolve(dir, path))),
    })),
  );
  let adrs: Array<{ path: string; head: string }> | null = null;
  const adrDir = resolve(dir, ADR_DIR);
  // Only a real folder, and only regular files in it: a symlink could point outside the brain.
  if ((await lstat(adrDir).catch(() => null))?.isDirectory()) {
    const names = (await readdir(adrDir).catch(() => [] as string[]))
      .filter((n) => /\.md$/i.test(n))
      .sort();
    adrs = [];
    for (const name of names) {
      if (adrs.length >= MAX_ADRS) break;
      const path = resolve(adrDir, name);
      if (!(await lstat(path).catch(() => null))?.isFile()) continue;
      const head = await readHead(path, ADR_HEAD_CHARS);
      if (head !== null) adrs.push({ path: `${ADR_DIR}/${name}`, head });
    }
  }
  return { files, adr_dir: ADR_DIR, adrs };
}

/** The first `chars` characters of a file, reading no more than it needs. */
async function readHead(path: string, chars: number): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, "r");
    // UTF-8: at most 4 bytes per character.
    const buffer = Buffer.alloc(chars * 4);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    // UTF-16 units, as the server counts them.
    return new TextDecoder().decode(buffer.subarray(0, bytesRead)).slice(0, chars);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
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

  const body: Record<string, unknown> = { plan };
  const sent = [project.plan_path];
  const warnings: string[] = [];
  const wanted = EXTRA_FILES.filter((f) => project[f.pathField]);
  // One read of the OpenAPI document: the other files and the health check (T3.2) are optional.
  const accepted = await brainSyncFields(client);
  if (accepted.has("brain_files")) body.brain_files = await brainFiles(dir, project);
  if (wanted.length > 0) {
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
