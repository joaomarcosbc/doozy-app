import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { run, type Io } from "../../packages/cli/src/cli.ts";
import type { Actor } from "@/server/auth/actor";
import { projects } from "@/server/db/schema";
import { updateProjectLink } from "@/server/services/project-link";
import { createAgentToken, revokeAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";

// The CLI's commands, run as `doozy …` would run them, against /api/v1 on a test database. The
// API is served by the real handler through the CLI's `fetch`, so no server or port is needed.

const testDb = setupTestDb();
const api = apiClient(() => testDb.db);
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const BASE = "https://doozy.test";
const PLAN = join(process.cwd(), "tests/fixtures/plans/canonical.md");

let WRITE = "";
let READ = "";
let REVOKED = "";
let home = "";
let requests: Request[] = [];

beforeAll(async () => {
  const svc = { db: testDb.db, actor: JOAO };
  WRITE = (await createAgentToken(svc, { name: "cli", scope: "write" })).value;
  READ = (await createAgentToken(svc, { name: "cli-leitura", scope: "read" })).value;
  const r = await createAgentToken(svc, { name: "cli-velho", scope: "write" });
  REVOKED = r.value;
  await revokeAgentToken(svc, r.token.id);
  for (const key of ["CLI", "HORTA", "GHUB"]) {
    const res = await api.call("POST", "/projects", {
      token: WRITE,
      body: { key, name: `Projeto ${key}` },
    });
    expect(res.status).toBe(201);
  }
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "doozy-cli-"));
  requests = [];
});
afterEach(() => rm(home, { recursive: true, force: true }));

type Ran = { code: number; stdout: string; stderr: string; all: string };

async function doozy(
  argv: string[],
  options: { paste?: string; cwd?: string; fetch?: Io["fetch"] } = {},
): Promise<Ran> {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    fetch: options.fetch ?? api.fetch(requests),
    env: { DOOZY_URL: BASE },
    home,
    cwd: options.cwd ?? home,
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    readSecret: async () => options.paste ?? "",
  });
  return { code, stdout, stderr, all: stdout + stderr };
}

const configFile = () => join(home, ".config", "doozy", "config.json");

async function login(token = WRITE) {
  const res = await doozy(["login"], { paste: `${token}\n` });
  expect(res.code, res.all).toBe(0);
  return res;
}

describe("doozy login", () => {
  it("logs in over a broken config file; other commands say how to fix it", async () => {
    await mkdir(join(home, ".config", "doozy"), { recursive: true, mode: 0o700 });
    await writeFile(configFile(), "{ quebrado", { mode: 0o600 });
    const ls = await doozy(["ls"]);
    expect(ls.code).not.toBe(0);
    expect(ls.stderr).toContain("doozy login");
    await login();
    expect(JSON.parse(await readFile(configFile(), "utf8"))).toEqual({ token: WRITE });
  });

  it("checks the token and saves it in ~/.config/doozy/config.json, mode 600, without printing it", async () => {
    const res = await login();
    expect(res.stdout).toContain("Conectado a https://doozy.test como cli (escopo write)");
    expect(res.stdout).toContain(configFile());
    expect(res.all).not.toContain(WRITE);

    expect(JSON.parse(await readFile(configFile(), "utf8"))).toEqual({ token: WRITE });
    expect((await stat(configFile())).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, ".config", "doozy"))).mode & 0o777).toBe(0o700);
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "GET /api/v1/me",
    ]);
    expect(requests[0].headers.get("authorization")).toBe(`Bearer ${WRITE}`);

    // Logging in again (another token) keeps the file at 600.
    await login(READ);
    expect(JSON.parse(await readFile(configFile(), "utf8"))).toEqual({ token: READ });
    expect((await stat(configFile())).mode & 0o777).toBe(0o600);
  });

  it("--url is saved with the token", async () => {
    const res = await doozy(["login", "--url", "http://localhost:3000/"], {
      paste: WRITE,
      fetch: async (input, init) =>
        api.fetch(requests)(String(input).replace("http://localhost:3000", BASE), init),
    });
    expect(res.code, res.all).toBe(0);
    expect(JSON.parse(await readFile(configFile(), "utf8"))).toEqual({
      url: "http://localhost:3000",
      token: WRITE,
    });
  });

  it("saves nothing for a revoked or malformed token, and never echoes it", async () => {
    for (const paste of [REVOKED, `${WRITE}x`, "not-a-token", ""]) {
      const res = await doozy(["login"], { paste });
      expect(res.code).not.toBe(0);
      if (paste.length >= 8) expect(res.all).not.toContain(paste);
      expect(res.all).not.toContain(WRITE);
      await expect(stat(configFile())).rejects.toThrow();
    }
    const revoked = await doozy(["login"], { paste: REVOKED });
    expect(revoked.stderr).toContain("Token inválido ou revogado");
  });

  it("refuses plain HTTP to another host (the token would travel in clear)", async () => {
    const res = await doozy(["login", "--url", "http://doozy.example"], { paste: WRITE });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("https://");
    expect(requests).toHaveLength(0);
  });
});

describe("cards", () => {
  beforeEach(() => login());

  it("add, ls, show, move and today", async () => {
    const added = await doozy(["add", "Comprar sementes", "-p", "cli"]);
    expect(added.code, added.all).toBe(0);
    expect(added.stdout).toContain("Criado CLI-1 (Projeto CLI, Backlog): Comprar sementes");
    expect(added.stdout).toContain("https://doozy.test/projects/CLI/tasks/1");

    const inbox = await doozy(["add", "Ligar para o fornecedor"]);
    expect(inbox.stdout).toMatch(/Criado INBOX-\d+ \(Inbox\): Ligar para o fornecedor/);

    const ls = await doozy(["ls", "-p", "CLI"]);
    expect(ls.stdout).toMatch(/^CLI-1\s+Backlog\s+Comprar sementes$/m);
    expect(ls.stdout).not.toContain("INBOX-");
    expect((await doozy(["ls", "-p", "inbox"])).stdout).toContain("Ligar para o fornecedor");
    expect((await doozy(["ls", "-p", "CLI", "-s", "fazendo"])).stdout).toBe("Nenhum cartão.\n");

    const moved = await doozy(["move", "cli-1", "fazendo"]);
    expect(moved.code, moved.all).toBe(0);
    expect(moved.stdout).toBe("CLI-1 agora está em Fazendo.\n");
    expect((await doozy(["ls", "-s", "in_progress"])).stdout).toContain("CLI-1");

    const show = await doozy(["show", "CLI-1"]);
    expect(show.stdout).toContain("CLI-1 — Comprar sementes");
    expect(show.stdout).toContain("Projeto: Projeto CLI (CLI) · Coluna: Fazendo · Status: Fazendo");

    const today = await doozy(["today"]);
    expect(today.code, today.all).toBe(0);
    expect(today.stdout).toMatch(/^Hoje, \d{2}\/\d{2}\/\d{4}/);
    expect(today.stdout).toContain("Projeto CLI (CLI)");
    expect(today.stdout).toMatch(/CLI-1\s+Fazendo\s+Comprar sementes/);
    expect(today.stdout).toContain("Ligar para o fornecedor");
  });

  it("--json prints the API's JSON", async () => {
    const added = await doozy(["add", "Regar", "-p", "CLI", "--json"]);
    const task = JSON.parse(added.stdout);
    expect(task).toMatchObject({ title: "Regar", status: "backlog", project: { key: "CLI" } });
    const shown = JSON.parse((await doozy(["show", task.ref, "--json"])).stdout);
    expect(shown.id).toBe(task.id);
    const listed = JSON.parse((await doozy(["ls", "-p", "CLI", "--json"])).stdout);
    expect(listed.data.map((t: { ref: string }) => t.ref)).toContain(task.ref);
    expect(JSON.parse((await doozy(["today", "--json"])).stdout)).toHaveProperty("groups");
  });

  it("errors in PT-BR with a non-zero exit, never with the token", async () => {
    const cases: Array<[string[], number, string]> = [
      [["show", "CLI-999"], 1, "Não encontrado"],
      [["move", "CLI-1", "pronto"], 2, "Status desconhecido"],
      [["ls", "-p", "NOPE"], 1, "Não encontrado"],
      [["add"], 2, "Uso: doozy add"],
      [["frobnicate"], 2, "Comando desconhecido"],
      [["ls", "--dir", "/tmp"], 2, "Opção não aceita aqui: --dir"],
      [["show", WRITE], 2, "Cartão inválido"],
    ];
    for (const [argv, code, message] of cases) {
      const res = await doozy(argv);
      expect(res.code, argv.join(" ")).toBe(code);
      expect(res.stderr).toContain(message);
      expect(res.all).not.toContain(WRITE);
    }
  });

  it("a read token can list but not write", async () => {
    await login(READ);
    expect((await doozy(["ls"])).code).toBe(0);
    const res = await doozy(["add", "Não vai"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Sem permissão");
  });

  it("a network failure is reported without the token, even if the error carries it", async () => {
    const res = await doozy(["today"], {
      fetch: async () => {
        throw new TypeError("fetch failed", { cause: new Error(`refused for Bearer ${WRITE}`) });
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Não foi possível falar com https://doozy.test");
    expect(res.stderr).toContain("dz_***");
    expect(res.all).not.toContain(WRITE);
  });

  it("a revoked token says so", async () => {
    await writeFile(configFile(), JSON.stringify({ token: REVOKED }), { mode: 0o600 });
    const res = await doozy(["today"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Token inválido ou revogado");
    expect(res.all).not.toContain(REVOKED);
  });
});

describe("doozy sync-brain", () => {
  let brain = "";

  beforeEach(async () => {
    await login();
    brain = join(home, "brains", "horta");
    await mkdir(join(brain, "produto"), { recursive: true });
    await writeFile(join(brain, "produto", "Plano.md"), await readFile(PLAN, "utf8"));
    await writeFile(join(brain, "decisoes.md"), "# Decisões\n");
    await updateProjectLink({ db: testDb.db, actor: JOAO }, "HORTA", {
      appRepo: null,
      brainSource: "upload",
      brainRepo: null,
      planPath: "produto/Plano.md",
      questionsPath: null,
      decisionsPath: "decisoes.md",
      brainLocalPath: "~/brains/horta",
      automationEnabled: true,
    });
  });

  const syncBodies = () =>
    Promise.all(
      requests
        .filter((r) => r.url.endsWith("/brain-sync"))
        .map(async (r) => JSON.parse(await r.text())),
    );

  it("imports the plan from the project's local brain folder (source upload)", async () => {
    const res = await doozy(["sync-brain", "-p", "horta"]);
    expect(res.code, res.all).toBe(0);
    expect(res.stdout).toContain(`HORTA: plano importado de ${join(brain, "produto", "Plano.md")}`);
    expect(res.stdout).toMatch(/\d+ criados, 0 atualizados, 0 sem mudança\./);

    const tasks = (await api.call("GET", "/tasks?project=HORTA&limit=200", { token: WRITE })).body;
    expect(tasks.data.length).toBeGreaterThan(0);
    expect(tasks.data.map((t: { title: string }) => t.title)).toContain("T0.1 — Esqueleto do app");

    // The API takes decisions too (T2.7), so they go with the plan, and the brain files for the
    // health rules (T3.2).
    const [body] = await syncBodies();
    expect(Object.keys(body).sort()).toEqual(["brain_files", "commit_sha", "decisions", "plan"]);
    expect(body.brain_files).toEqual({
      files: [
        { path: "AGENTS.md", exists: false },
        { path: "README.md", exists: false },
        { path: "decisoes.md", exists: true },
        { path: "produto/Plano.md", exists: true },
      ],
      adr_dir: "arquitetura/adr",
      adrs: null,
    });
    expect(body.plan).toBe(await readFile(PLAN, "utf8"));
    expect(body.commit_sha).toBeNull(); // not a git repo
    expect(res.all).not.toContain(WRITE);
  });

  it("without -p: the projects whose brain folder holds the current folder; --json", async () => {
    await doozy(["sync-brain", "-p", "HORTA"]);
    const res = await doozy(["sync-brain", "--json"], { cwd: join(brain, "produto") });
    expect(res.code, res.all).toBe(0);
    const data = JSON.parse(res.stdout);
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ project: "HORTA", created: 0, updated: 0 });
    expect(data[0].unchanged).toBeGreaterThan(0);

    const elsewhere = await doozy(["sync-brain"], { cwd: home });
    expect(elsewhere.code).toBe(2);
    expect(elsewhere.stderr).toContain("Use -p CHAVE");
  });

  it("--dir reads another folder; a missing plan is an error that sends nothing", async () => {
    const res = await doozy(["sync-brain", "-p", "HORTA", "--dir", join(home, "nada")]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `O plano não está em ${join(home, "nada", "produto", "Plano.md")}`,
    );
    expect(await syncBodies()).toHaveLength(0);

    await rm(join(brain, "produto", "Plano.md"));
    const other = join(home, "copia");
    await mkdir(join(other, "produto"), { recursive: true });
    await writeFile(join(other, "produto", "Plano.md"), await readFile(PLAN, "utf8"));
    const ok = await doozy(["sync-brain", "-p", "HORTA", "--dir", other]);
    expect(ok.code, ok.all).toBe(0);
  });

  it("sends the brain's commit when the files are as committed", async () => {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", brain, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        {
          encoding: "utf8",
        },
      ).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "plano");
    const head = git("rev-parse", "HEAD");

    await doozy(["sync-brain", "-p", "HORTA"]);
    await writeFile(join(brain, "produto", "Plano.md"), `${await readFile(PLAN, "utf8")}\n`);
    await doozy(["sync-brain", "-p", "HORTA"]);
    const bodies = await syncBodies();
    expect(bodies.map((b) => b.commit_sha)).toEqual([head, null]);
  });

  it("a GitHub brain is refused before anything is read or sent", async () => {
    await testDb.db
      .update(projects)
      .set({
        brainSource: "github",
        brainRepo: "acme/brain",
        planPath: "produto/Plano.md",
        brainLocalPath: brain,
      })
      .where(eq(projects.key, "GHUB"));
    const res = await doozy(["sync-brain", "-p", "GHUB"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("está no GitHub");
    expect(await syncBodies()).toHaveLength(0);
  });

  it("a project without brain source or local folder says what to fill in", async () => {
    // No brain source: switching it off stops the CLI too, even for a shared brain folder.
    const none = await doozy(["sync-brain", "-p", "CLI"]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("não tem fonte do brain");

    await testDb.db
      .update(projects)
      .set({ brainSource: "upload", planPath: "plano.md" })
      .where(eq(projects.key, "CLI"));
    const res = await doozy(["sync-brain", "-p", "CLI"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("não tem a pasta local do brain");
  });
});
