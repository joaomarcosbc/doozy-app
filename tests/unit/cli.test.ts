import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { brainSyncFields, expandHome, isInside, syncBrain } from "../../packages/cli/src/brain.ts";
import { parseRef, parseStatus } from "../../packages/cli/src/cli.ts";
import { ApiError, apiClient, type ApiClient } from "../../packages/cli/src/client.ts";
import {
  checkBaseUrl,
  configPath,
  readConfig,
  resolveBaseUrl,
  writeConfig,
} from "../../packages/cli/src/config.ts";
import { redact } from "../../packages/cli/src/redact.ts";
import type { Project } from "../../packages/cli/src/types.ts";

const TOKEN = `dz_${"aB3".repeat(14)}x`;

let dir = "";
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "doozy-cli-unit-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("config", () => {
  it("lives in ~/.config/doozy/config.json unless DOOZY_CONFIG says otherwise", () => {
    expect(configPath({}, "/home/j")).toBe("/home/j/.config/doozy/config.json");
    expect(configPath({ DOOZY_CONFIG: "/tmp/c.json" }, "/home/j")).toBe("/tmp/c.json");
  });

  it("is written with mode 600 in a 700 folder, also over an existing file", async () => {
    const path = join(dir, "doozy", "config.json");
    await writeConfig(path, { token: TOKEN });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "doozy"))).mode & 0o777).toBe(0o700);
    await chmod(path, 0o644);
    await writeConfig(path, { url: "https://x.test", token: TOKEN });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readConfig(path, () => {})).toEqual({ url: "https://x.test", token: TOKEN });
  });

  it("closes a config others can read, and says so", async () => {
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({ token: TOKEN }), { mode: 0o644 });
    await chmod(path, 0o644);
    const warnings: string[] = [];
    expect(await readConfig(path, (w) => warnings.push(w))).toEqual({ token: TOKEN });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(warnings.join()).toContain("600");
  });

  it("a missing file is an empty config; a broken one is an error without its content", async () => {
    expect(await readConfig(join(dir, "none.json"), () => {})).toEqual({});
    const path = join(dir, "broken.json");
    await writeFile(path, `{"token":"${TOKEN}"`, { mode: 0o600 });
    const error = String(await readConfig(path, () => {}).catch((e: Error) => e));
    expect(error).toMatch(/não é um JSON válido/);
    expect(error).not.toContain(TOKEN);
  });

  it("base URL: env, then config, then the published app; HTTPS except locally", () => {
    expect(resolveBaseUrl({}, {})).toBe("https://doozy.joaomarcos.dev");
    expect(resolveBaseUrl({}, { url: "https://a.test/" })).toBe("https://a.test");
    expect(resolveBaseUrl({ DOOZY_URL: "http://localhost:3000" }, { url: "https://a.test" })).toBe(
      "http://localhost:3000",
    );
    expect(checkBaseUrl("http://127.0.0.1:3100")).toBe("http://127.0.0.1:3100");
    expect(() => checkBaseUrl("http://doozy.example")).toThrow(/https/);
    expect(() => checkBaseUrl("https://u:p@doozy.example")).toThrow();
    expect(() => checkBaseUrl("não é url")).toThrow(/URL inválida/);
  });
});

describe("redact", () => {
  it("removes the saved token and anything shaped like a token", () => {
    expect(redact(`Bearer ${TOKEN} falhou`, [TOKEN])).toBe("Bearer dz_*** falhou");
    expect(redact(`outro dz_abcdefgh12345678 aqui`)).toBe("outro dz_*** aqui");
    expect(redact("sem token, dz_ curto")).toBe("sem token, dz_ curto");
    // A token-like secret that isn't base62 (e.g. pasted with a stray character) still goes.
    expect(redact("x-y-z!secret!", ["x-y-z!secret!"])).toBe("dz_***");
  });
});

describe("arguments", () => {
  it("statuses in English or PT-BR", () => {
    expect(parseStatus("fazendo")).toBe("in_progress");
    expect(parseStatus("Feito")).toBe("done");
    expect(parseStatus("revisão")).toBe("review");
    expect(parseStatus("todo")).toBe("todo");
    expect(() => parseStatus("pronto")).toThrow(/Status desconhecido/);
  });

  it("card refs", () => {
    expect(parseRef("doozy-12")).toBe("DOOZY-12");
    expect(parseRef("INBOX-3")).toBe("INBOX-3");
    expect(() => parseRef("12")).toThrow(/CHAVE-N/);
  });

  it("local brain paths", () => {
    expect(expandHome("~/dev/x/brain", "/home/j")).toBe("/home/j/dev/x/brain");
    expect(expandHome("/abs", "/home/j")).toBe("/abs");
    expect(isInside("/home/j/brain/produto", "/home/j/brain")).toBe(true);
    expect(isInside("/home/j/brain", "/home/j/brain")).toBe(true);
    expect(isInside("/home/j/brain-2", "/home/j/brain")).toBe(false);
  });
});

describe("client", () => {
  it("sends the token only as a header, refuses redirects, and maps errors", async () => {
    const seen: RequestInit[] = [];
    const client = apiClient("https://a.test", TOKEN, async (url, init) => {
      seen.push(init!);
      expect(String(url)).toBe("https://a.test/api/v1/tasks/X-1");
      return Response.json(
        { error: { code: "conflict", message: "no", details: { reason: "brain_on_github" } } },
        { status: 409 },
      );
    });
    const error = await client.request<never>("GET", "/tasks/X-1").catch((e: ApiError) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toContain("está no GitHub");
    expect(seen[0].redirect).toBe("error");
    expect((seen[0].headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  });
});

describe("sync-brain and the other brain files", () => {
  const project: Project = {
    id: "p",
    key: "HORTA",
    name: "Horta",
    archived_at: null,
    brain_source: "upload",
    plan_path: "plano.md",
    questions_path: "perguntas.md",
    decisions_path: "decisoes.md",
    brain_local_path: null,
  };

  /** A client whose OpenAPI document lists these brain-sync fields. */
  function stub(fields: string[], sent: unknown[]): ApiClient {
    return {
      baseUrl: "https://a.test",
      async request<T>(method: string, path: string, options?: { body?: unknown }) {
        if (path === "/openapi.json") {
          return {
            paths: {
              "/api/v1/projects/{key}/brain-sync": {
                post: {
                  requestBody: {
                    content: {
                      "application/json": { schema: { $ref: "#/components/schemas/Sync" } },
                    },
                  },
                },
              },
            },
            components: {
              schemas: { Sync: { properties: Object.fromEntries(fields.map((f) => [f, {}])) } },
            },
          } as T;
        }
        expect(method).toBe("POST");
        sent.push(options?.body);
        return { created: 0, updated: 0, removed: 0, unchanged: 0, warnings: [] } as T;
      },
    };
  }

  beforeEach(async () => {
    await writeFile(join(dir, "plano.md"), "# Plano");
    await writeFile(join(dir, "decisoes.md"), "# Decisões");
  });

  it("reads the accepted fields from the OpenAPI document", async () => {
    expect([...(await brainSyncFields(stub(["plan", "commit_sha"], [])))]).toEqual([
      "plan",
      "commit_sha",
    ]);
  });

  it("sends questions and decisions only when the API takes them; a missing file is a warning", async () => {
    const sent: unknown[] = [];
    const opts = { dir, home: dir, cwd: dir };
    await syncBrain(stub(["plan", "commit_sha"], sent), project, opts);
    const later = await syncBrain(
      stub(["plan", "commit_sha", "questions", "decisions"], sent),
      project,
      opts,
    );
    expect(sent).toEqual([
      { plan: "# Plano", commit_sha: null },
      { plan: "# Plano", decisions: "# Decisões", commit_sha: null },
    ]);
    expect(later.warnings.join()).toContain("perguntas.md não existe");
  });

  it("sends the brain files for the health rules when the API takes them (T3.2)", async () => {
    await writeFile(join(dir, "AGENTS.md"), "# Agentes");
    await mkdir(join(dir, "arquitetura", "adr"), { recursive: true });
    await writeFile(
      join(dir, "arquitetura", "adr", "0001-x.md"),
      `# ADR-0001 — X\n\n- **Status:** Proposto\n${"y".repeat(5_000)}`,
    );
    const sent: Array<Record<string, unknown>> = [];
    await syncBrain(stub(["plan", "brain_files"], sent), project, { dir, home: dir, cwd: dir });
    const files = sent[0].brain_files as {
      files: Array<{ path: string; exists: boolean }>;
      adr_dir: string;
      adrs: Array<{ path: string; head: string }>;
    };
    expect(files.files).toEqual([
      { path: "AGENTS.md", exists: true },
      { path: "README.md", exists: false },
      { path: "decisoes.md", exists: true },
      { path: "plano.md", exists: true },
    ]);
    expect(files.adr_dir).toBe("arquitetura/adr");
    expect(files.adrs.map((a) => a.path)).toEqual(["arquitetura/adr/0001-x.md"]);
    expect(files.adrs[0].head.length).toBe(4_000);

    // No ADR folder: null; an API without the field gets nothing.
    await rm(join(dir, "arquitetura"), { recursive: true });
    await syncBrain(stub(["plan", "brain_files"], sent), project, { dir, home: dir, cwd: dir });
    expect((sent[1].brain_files as { adrs: unknown }).adrs).toBeNull();
    await syncBrain(stub(["plan"], sent), project, { dir, home: dir, cwd: dir });
    expect(sent[2]).not.toHaveProperty("brain_files");
  });

  it("skips ADR symlinks and folders; a missing OpenAPI document sends only the plan", async () => {
    const adr = join(dir, "arquitetura", "adr");
    await mkdir(join(adr, "pasta.md"), { recursive: true });
    await writeFile(join(dir, "fora.md"), "# Fora do brain");
    await symlink(join(dir, "fora.md"), join(adr, "0002-link.md"));
    await writeFile(join(adr, "0001-x.md"), "# ADR-0001 — X\n- **Status:** Aceito\n");
    const sent: Array<Record<string, unknown>> = [];
    await syncBrain(stub(["plan", "brain_files"], sent), project, { dir, home: dir, cwd: dir });
    const adrs = (sent[0].brain_files as { adrs: Array<{ path: string }> }).adrs;
    expect(adrs.map((a) => a.path)).toEqual(["arquitetura/adr/0001-x.md"]);

    const broken = stub(["plan", "brain_files", "decisions"], sent);
    const noDoc: ApiClient = {
      ...broken,
      request: (method, path, options) =>
        path === "/openapi.json"
          ? Promise.reject(new ApiError(503, "unavailable", "indisponível", {}))
          : broken.request(method, path, options),
    };
    await syncBrain(noDoc, project, { dir, home: dir, cwd: dir });
    expect(sent[1]).toEqual({ plan: "# Plano", commit_sha: null });
  });

  it("reads the OpenAPI document once, even when the project has only a plan", async () => {
    const sent: unknown[] = [];
    const client = stub([], sent);
    const calls: string[] = [];
    const spy: ApiClient = {
      ...client,
      request: (method, path, options) => (calls.push(path), client.request(method, path, options)),
    };
    await syncBrain(
      spy,
      { ...project, questions_path: null, decisions_path: null },
      {
        dir,
        home: dir,
        cwd: dir,
      },
    );
    expect(calls).toEqual(["/openapi.json", "/projects/HORTA/brain-sync"]);
  });

  it("reads relative to the current folder when --dir is relative", async () => {
    await mkdir(join(dir, "b"));
    await writeFile(join(dir, "b", "plano.md"), "# Outro");
    const sent: unknown[] = [];
    const res = await syncBrain(
      stub([], sent),
      { ...project, questions_path: null, decisions_path: null },
      {
        dir: "b",
        home: "/nowhere",
        cwd: dir,
      },
    );
    expect(res.file).toBe(join(dir, "b", "plano.md"));
    expect(sent).toEqual([{ plan: "# Outro", commit_sha: null }]);
    expect(await readFile(res.file, "utf8")).toBe("# Outro");
  });

  it("syncs only projects whose brain source is upload", async () => {
    const opts = { dir, home: dir, cwd: dir };
    await expect(syncBrain(stub([], []), { ...project, brain_source: null }, opts)).rejects.toThrow(
      /não tem fonte do brain/,
    );
  });

  it("refuses a brain path that leaves the brain folder", async () => {
    const opts = { dir, home: dir, cwd: dir };
    for (const plan_path of ["../fora.md", "/etc/hosts"]) {
      await expect(syncBrain(stub([], []), { ...project, plan_path }, opts)).rejects.toThrow(
        /sai da pasta do brain/,
      );
    }
  });
});
