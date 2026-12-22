import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { uniqueKey, withAppDb } from "./fixtures/auth";
import { withToken } from "./fixtures/tokens";

const MAIN = join(process.cwd(), "packages/cli/src/main.ts");

const PLAN = [
  "# Plano",
  "",
  "## FASE 0 — Base",
  "",
  "### T0.1 — Primeira tarefa",
  "**Prompt:**",
  "> Faça a primeira.",
  "",
  "**Critérios de aceite:**",
  "- [ ] Feita.",
  "",
].join("\n");

test("the doozy CLI, as a process, against the real server", async ({ baseURL }) => {
  const home = mkdtempSync(join(tmpdir(), "doozy-cli-e2e-"));
  await withToken(
    async (token) => {
      // The real binary (Node strips the types), with its own HOME so the config is the test's.
      const doozy = (args: string[], input?: string) => {
        const res = spawnSync(process.execPath, [MAIN, ...args], {
          cwd: home,
          input,
          encoding: "utf8",
          env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: home, DOOZY_URL: baseURL },
        });
        const all = `${res.stdout}${res.stderr}`;
        expect(all).not.toContain(token);
        return { code: res.status, stdout: res.stdout, all };
      };

      const login = doozy(["login"], `${token}\n`);
      expect(login.code, login.all).toBe(0);
      const config = join(home, ".config", "doozy", "config.json");
      expect(statSync(config).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(config, "utf8")).token).toBe(token);

      const key = uniqueKey();
      const brain = join(home, "brain");
      mkdirSync(join(brain, "produto"), { recursive: true });
      writeFileSync(join(brain, "produto", "Plano-Implementacao.md"), PLAN);
      const created = await fetch(new URL("/api/v1/projects", baseURL), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ key, name: `CLI ${key}` }),
      });
      expect(created.status).toBe(201);
      await withAppDb((db) =>
        db.query(
          `update projects set brain_source = 'upload', plan_path = 'produto/Plano-Implementacao.md',
             brain_local_path = '~/brain' where key = $1`,
          [key],
        ),
      );

      const sync = doozy(["sync-brain", "-p", key]);
      expect(sync.code, sync.all).toBe(0);
      expect(sync.stdout).toContain(`${key}: plano importado`);
      expect(sync.stdout).toContain("1 criados");

      const ls = doozy(["ls", "-p", key]);
      expect(ls.stdout).toMatch(
        new RegExp(`^${key}-1\\s+Backlog\\s+T0\\.1 — Primeira tarefa$`, "m"),
      );

      const move = doozy(["move", `${key}-1`, "fazendo"]);
      expect(move.code, move.all).toBe(0);
      const show = JSON.parse(doozy(["show", `${key}-1`, "--json"]).stdout);
      expect(show).toMatchObject({ ref: `${key}-1`, status: "in_progress" });
      expect(doozy(["today"]).stdout).toContain(`${key}-1`);
    },
    { name: "e2e-cli" },
  );
  rmSync(home, { recursive: true, force: true });
});
