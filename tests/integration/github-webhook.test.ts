import { sign } from "@octokit/webhooks-methods";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import {
  activity,
  githubDeliveries,
  githubInstallations,
  planImports,
  projects,
  tasks,
} from "@/server/db/schema";
import type { GitHubAppClient } from "@/server/github/client";
import { syncFromGitHub } from "@/server/github/sync";
import { handleGitHubWebhook } from "@/server/github/webhook";
import { listGitHubInstallations } from "@/server/services/github";
import { createProject } from "@/server/services/projects";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const SECRET = "test-webhook-secret";
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };

let deliveries = 0;
async function deliver(
  event: string,
  payload: unknown,
  opts: {
    id?: string;
    secret?: string | null;
    signature?: string | null;
    client?: Pick<GitHubAppClient, "headCommit" | "readFile"> | null;
  } = {},
) {
  const body = JSON.stringify(payload);
  const id = opts.id ?? `delivery-${++deliveries}`;
  const headers = new Headers({
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": id,
  });
  const signature =
    opts.signature === undefined ? await sign(opts.secret ?? SECRET, body) : opts.signature;
  if (signature !== null) headers.set("x-hub-signature-256", signature);
  const res = await handleGitHubWebhook(
    new Request("http://localhost/api/github/webhook", { method: "POST", headers, body }),
    { db: () => testDb.db, secret: () => SECRET, client: () => opts.client ?? null },
  );
  return { res, id, json: (await res.json()) as Record<string, unknown> };
}

const installation = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  account: { login: "joaomarcosbc", type: "User" },
  repository_selection: "selected",
  suspended_at: null,
  ...extra,
});
const repo = (id: number, name: string, isPrivate = true) => ({
  id,
  name,
  full_name: `joaomarcosbc/${name}`,
  private: isPrivate,
});

const stored = (installationId: number) =>
  testDb.db
    .select()
    .from(githubInstallations)
    .where(eq(githubInstallations.installationId, installationId))
    .then((rows) => rows[0]);

const count = async (table: typeof githubDeliveries | typeof githubInstallations) =>
  (await testDb.db.select({ n: sql<number>`count(*)::int` }).from(table))[0].n;

describe("GitHub webhook signature", () => {
  it("rejects a bad, foreign or missing signature with 401 and no effect", async () => {
    const payload = { action: "created", installation: installation(1), repositories: [] };
    for (const opts of [
      { secret: "another-secret" },
      { signature: "sha256=" + "0".repeat(64) },
      { signature: "not-a-signature" },
      { signature: null },
    ]) {
      const { res, json } = await deliver("installation", payload, opts);
      expect(res.status).toBe(401);
      expect((json.error as { code: string }).code).toBe("unauthorized");
    }
    expect(await count(githubDeliveries)).toBe(0);
    expect(await count(githubInstallations)).toBe(0);
  });

  it("rejects a body changed after signing", async () => {
    const body = JSON.stringify({ action: "created", installation: installation(2) });
    const signature = await sign(SECRET, body);
    const res = await handleGitHubWebhook(
      new Request("http://localhost/api/github/webhook", {
        method: "POST",
        headers: {
          "x-github-event": "installation",
          "x-github-delivery": "tampered",
          "x-hub-signature-256": signature,
        },
        body: body.replace('"created"', '"deleted"'),
      }),
      { db: () => testDb.db, secret: () => SECRET },
    );
    expect(res.status).toBe(401);
    expect(await count(githubDeliveries)).toBe(0);
  });

  it("answers 503 when no secret is configured", async () => {
    const res = await handleGitHubWebhook(
      new Request("http://localhost/api/github/webhook", { method: "POST", body: "{}" }),
      { db: () => testDb.db, secret: () => null },
    );
    expect(res.status).toBe(503);
  });

  it("needs the event and delivery headers", async () => {
    const body = "{}";
    const res = await handleGitHubWebhook(
      new Request("http://localhost/api/github/webhook", {
        method: "POST",
        headers: { "x-hub-signature-256": await sign(SECRET, body) },
        body,
      }),
      { db: () => testDb.db, secret: () => SECRET },
    );
    expect(res.status).toBe(422);
  });
});

describe("GitHub webhook deliveries", () => {
  it("processes the same delivery once", async () => {
    const payload = {
      action: "created",
      installation: installation(10),
      repositories: [repo(101, "doozy-brain")],
    };
    const first = await deliver("installation", payload, { id: "same-delivery" });
    expect(first.res.status).toBe(200);
    expect(first.json).toEqual({ duplicate: false, handled: "installation.created" });

    // Uninstalled in between: replaying the creation must not bring the installation back.
    await deliver("installation", { action: "deleted", installation: installation(10) });
    expect(await stored(10)).toBeUndefined();

    const again = await deliver("installation", payload, { id: "same-delivery" });
    expect(again.res.status).toBe(200);
    expect(again.json).toEqual({ duplicate: true, handled: "duplicate" });
    expect(await stored(10)).toBeUndefined();
    const created = await testDb.db
      .select()
      .from(activity)
      .where(eq(activity.action, "github.installation.created"));
    expect(created.filter((a) => a.entityId === "10")).toHaveLength(1);
  });

  it("processes concurrent copies of a delivery once", async () => {
    const payload = {
      action: "created",
      installation: installation(11),
      repositories: [repo(111, "a")],
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => deliver("installation", payload, { id: "concurrent" })),
    );
    expect(results.filter((r) => r.json.duplicate === false)).toHaveLength(1);
    expect(results.every((r) => r.res.status === 200)).toBe(true);
  });

  it("records events without a handler yet (push, pull_request, checks, ping)", async () => {
    for (const event of ["push", "pull_request", "check_suite", "check_run", "ping"]) {
      const { res, json, id } = await deliver(event, {
        action: event === "push" ? undefined : "opened",
        installation: { id: 12 },
      });
      expect(res.status).toBe(200);
      // A push that isn't to a linked brain is recorded and ignored.
      expect(json).toEqual({
        duplicate: false,
        handled: event === "push" ? "push.ignored" : "recorded",
      });
      const [row] = await testDb.db
        .select()
        .from(githubDeliveries)
        .where(eq(githubDeliveries.deliveryId, id));
      expect(row).toMatchObject({ event, installationId: 12 });
    }
  });

  it("keeps a failed delivery retryable", async () => {
    const bad = { action: "created", installation: { id: "not-a-number" } };
    const { res, id } = await deliver("installation", bad);
    expect(res.status).toBe(422);
    const rows = await testDb.db
      .select()
      .from(githubDeliveries)
      .where(eq(githubDeliveries.deliveryId, id));
    expect(rows).toHaveLength(0);
  });

  it("prunes deliveries older than 30 days", async () => {
    await testDb.db.insert(githubDeliveries).values({
      deliveryId: "ancient",
      event: "push",
      receivedAt: new Date(Date.now() - 31 * 86_400_000),
    });
    await deliver("ping", { zen: "Keep it logically awesome." });
    const rows = await testDb.db
      .select()
      .from(githubDeliveries)
      .where(eq(githubDeliveries.deliveryId, "ancient"));
    expect(rows).toHaveLength(0);
  });
});

describe("installations from webhooks", () => {
  it("follows the installation through its life", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(20),
      repositories: [repo(202, "doozy-brain"), repo(201, "doozy-app", false)],
    });
    expect(await stored(20)).toMatchObject({
      accountLogin: "joaomarcosbc",
      accountType: "User",
      repositorySelection: "selected",
      suspendedAt: null,
      repos: [
        { id: 201, fullName: "joaomarcosbc/doozy-app", private: false },
        { id: 202, fullName: "joaomarcosbc/doozy-brain", private: true },
      ],
    });

    await deliver("installation_repositories", {
      action: "added",
      installation: installation(20),
      repository_selection: "selected",
      repositories_added: [repo(203, "sca-brain")],
      repositories_removed: [],
    });
    await deliver("installation_repositories", {
      action: "removed",
      installation: installation(20),
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [repo(201, "doozy-app", false)],
    });
    expect((await stored(20)).repos.map((r) => r.fullName)).toEqual([
      "joaomarcosbc/doozy-brain",
      "joaomarcosbc/sca-brain",
    ]);

    await deliver("installation", {
      action: "suspend",
      installation: installation(20, { suspended_at: "2026-12-21T12:00:00Z" }),
    });
    const suspended = await stored(20);
    expect(suspended.suspendedAt?.toISOString()).toBe("2026-12-21T12:00:00.000Z");
    expect(suspended.repos).toHaveLength(2); // a suspension doesn't lose the repos

    await deliver("installation", { action: "unsuspend", installation: installation(20) });
    expect((await stored(20)).suspendedAt).toBeNull();

    await deliver("installation", { action: "deleted", installation: installation(20) });
    expect(await stored(20)).toBeUndefined();

    const actions = await testDb.db
      .select({ action: activity.action, actorType: activity.actorType })
      .from(activity)
      .where(eq(activity.entityId, "20"));
    expect(actions.map((a) => a.action)).toEqual([
      "github.installation.created",
      "github.installation.updated",
      "github.installation.updated",
      "github.installation.updated",
      "github.installation.updated",
      "github.installation.deleted",
    ]);
    expect(new Set(actions.map((a) => a.actorType))).toEqual(new Set(["github"]));
  });

  it("ignores installation_repositories for an unknown installation (missed or deleted)", async () => {
    const { json } = await deliver("installation_repositories", {
      action: "added",
      installation: installation(30, { repository_selection: "all" }),
      repository_selection: "all",
      repositories_added: [repo(301, "x")],
      repositories_removed: [],
    });
    expect(json).toEqual({
      duplicate: false,
      handled: "installation_repositories.unknown_installation",
    });
    expect(await stored(30)).toBeUndefined();
  });

  it("serializes a webhook and a sync creating the same installation", async () => {
    const snapshot = {
      installationId: 31,
      accountLogin: "joaomarcosbc",
      accountType: "User",
      repositorySelection: "all",
      suspendedAt: null,
      repos: [{ id: 311, fullName: "joaomarcosbc/y", private: true }],
    };
    const results = await Promise.allSettled([
      deliver("installation", {
        action: "created",
        installation: installation(31, { repository_selection: "all" }),
        repositories: [repo(311, "y")],
      }),
      syncFromGitHub({ db: testDb.db, actor: JOAO }, { listInstallations: async () => [snapshot] }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const [webhook] = results as [PromiseFulfilledResult<{ res: Response }>, unknown];
    expect(webhook.value.res.status).toBe(200);
    expect((await stored(31)).repos.map((r) => r.fullName)).toEqual(["joaomarcosbc/y"]);
  });

  it("accepts an account with a slug instead of a login", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(32, { account: { slug: "acme", type: "Enterprise" } }),
      repositories: [],
    });
    expect(await stored(32)).toMatchObject({ accountLogin: "acme", accountType: "Enterprise" });
  });
});

describe("sync from the GitHub API", () => {
  const client = (snapshots: Awaited<ReturnType<GitHubAppClient["listInstallations"]>>) => ({
    listInstallations: async () => snapshots,
  });

  it("stores what the API reports and drops installations it no longer reports", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(40),
      repositories: [repo(401, "old")],
    });
    const result = await syncFromGitHub(
      { db: testDb.db, actor: JOAO },
      client([
        {
          installationId: 41,
          accountLogin: "joaomarcosbc",
          accountType: "User",
          repositorySelection: "all",
          suspendedAt: null,
          repos: [
            { id: 412, fullName: "joaomarcosbc/doozy-brain", private: true, defaultBranch: "main" },
            { id: 411, fullName: "joaomarcosbc/doozy-app", private: false, defaultBranch: "main" },
          ],
        },
      ]),
    );
    expect(result).toEqual({ status: "synced", installations: 1, repos: 2 });

    const all = await listGitHubInstallations({ db: testDb.db, actor: JOAO });
    expect(all.map((i) => i.installationId)).not.toContain(40);
    const synced = all.find((i) => i.installationId === 41);
    expect(synced?.repos.map((r) => r.fullName)).toEqual([
      "joaomarcosbc/doozy-app",
      "joaomarcosbc/doozy-brain",
    ]);
    expect(synced?.repos[0].defaultBranch).toBe("main");

    // Nothing changed: no new activity.
    const before = (await testDb.db.select({ n: sql<number>`count(*)::int` }).from(activity))[0].n;
    await syncFromGitHub({ db: testDb.db, actor: JOAO }, client([...(await snapshotsOf(41))]));
    const after = (await testDb.db.select({ n: sql<number>`count(*)::int` }).from(activity))[0].n;
    expect(after).toBe(before);
  });

  const snapshotsOf = async (installationId: number) => {
    const row = await stored(installationId);
    return [
      {
        installationId: row.installationId,
        accountLogin: row.accountLogin,
        accountType: row.accountType,
        repositorySelection: row.repositorySelection,
        suspendedAt: row.suspendedAt,
        repos: row.repos,
      },
    ];
  };

  it("reports when the App's key is not configured", async () => {
    expect(await syncFromGitHub({ db: testDb.db, actor: JOAO }, null)).toEqual({
      status: "not_configured",
    });
  });
});

describe("push to a brain (T2.4)", () => {
  const SHA = "a".repeat(40);
  const PLAN = (title: string) =>
    [
      "## FASE 0 — Base",
      "",
      `### T0.1 — ${title}`,
      "**Prompt:**",
      "> Faça.",
      "",
      "**Critérios de aceite:**",
      "- [ ] Pronto.",
      "",
    ].join("\n");

  async function brainProject(
    key: string,
    planPath = "produto/Plano.md",
    brainRepo = "joaomarcosbc/horta-brain",
  ) {
    const p = await createProject({ db: testDb.db, actor: JOAO }, { key, name: key });
    await testDb.db
      .update(projects)
      .set({ brainSource: "github", brainRepo, planPath })
      .where(eq(projects.id, p.id));
    return p;
  }

  const push = (extra: Record<string, unknown> = {}) => ({
    ref: "refs/heads/main",
    before: "b".repeat(40),
    after: SHA,
    repository: { full_name: "JoaoMarcosBC/horta-brain", default_branch: "main" },
    installation: { id: 77 },
    commits: [{ added: [], modified: ["produto/Plano.md"], removed: [] }],
    ...extra,
  });

  function github(files: Record<string, string>, calls: string[] = []) {
    return {
      headCommit: async () => SHA,
      readFile: async (installationId: number, repo: string, path: string, ref: string) => {
        calls.push(`${installationId}:${repo}:${path}@${ref.slice(0, 7)}`);
        return files[path] ?? null;
      },
    };
  }

  it("a push touching the plan on the default branch reimports it, as the github actor", async () => {
    const p = await brainProject("PUSHA");
    const calls: string[] = [];
    const { res, json } = await deliver("push", push(), {
      client: github({ "produto/Plano.md": PLAN("Primeira") }, calls),
    });
    expect(res.status).toBe(200);
    expect(json).toEqual({ duplicate: false, handled: "push.plans_imported:1" });
    expect(calls).toEqual(["77:JoaoMarcosBC/horta-brain:produto/Plano.md@aaaaaaa"]);

    const [card] = await testDb.db.select().from(tasks).where(eq(tasks.projectId, p.id));
    expect(card).toMatchObject({ title: "T0.1 — Primeira", planRef: "T0.1" });
    const [imported] = await testDb.db
      .select()
      .from(planImports)
      .where(eq(planImports.projectId, p.id));
    expect(imported).toMatchObject({ source: "github", commitSha: SHA, actorType: "github" });
  });

  it("a push touching only the questions or decisions reimports with them (T2.7)", async () => {
    const p = await brainProject("PUSHQ", "produto/Q.md", "joaomarcosbc/caqui-brain");
    await testDb.db
      .update(projects)
      .set({ questionsPath: "operacao/perguntas.md", decisionsPath: "decisoes.md" })
      .where(eq(projects.id, p.id));
    const repository = { full_name: "joaomarcosbc/caqui-brain", default_branch: "main" };
    const files = {
      "produto/Q.md": PLAN("Caqui"),
      "operacao/perguntas.md":
        "| # | Pergunta | Quem | Resposta |\n|---|---|---|---|\n| P1 | Colher? | J | |\n",
      "decisoes.md":
        "| Data | Decisão | ADR |\n|---|---|---|\n| 01/12/2026 | Colher em dezembro | — |\n",
    };
    for (const [i, path] of ["operacao/perguntas.md", "decisoes.md"].entries()) {
      const calls: string[] = [];
      const { json } = await deliver(
        "push",
        push({
          repository,
          commits: [{ added: [], modified: [path] }],
          after: `${i + 1}`.repeat(40),
        }),
        { client: github(files, calls) },
      );
      expect(json.handled).toBe("push.plans_imported:1");
      expect(calls.map((c) => c.split(":").at(-1))).toEqual([
        "produto/Q.md@aaaaaaa",
        "operacao/perguntas.md@aaaaaaa",
        "decisoes.md@aaaaaaa",
      ]);
    }
    const [last] = await testDb.db
      .select()
      .from(planImports)
      .where(eq(planImports.projectId, p.id))
      .orderBy(sql`${planImports.createdAt} desc`)
      .limit(1);
    expect(last).toMatchObject({ questionCount: 1, decisionCount: 1, actorType: "github" });
  });

  it("ignores other branches, pushes that don't touch the plan, and branch deletions", async () => {
    await brainProject("PUSHB", "produto/Outro.md", "joaomarcosbc/pomar-brain");
    const calls: string[] = [];
    const client = github({}, calls);
    const repository = { full_name: "joaomarcosbc/pomar-brain", default_branch: "main" };
    const outro = [{ added: [], modified: ["produto/Outro.md"] }];
    for (const payload of [
      push({ repository, commits: outro, ref: "refs/heads/feature" }),
      push({ repository }), // touches produto/Plano.md, not this project's plan
      push({ repository, commits: outro, deleted: true, after: "0".repeat(40) }),
    ]) {
      const { json } = await deliver("push", payload, { client });
      expect(json.handled).toBe("push.ignored");
    }
    expect(calls).toEqual([]);
  });

  it("GitHub failing leaves nothing recorded, so a redelivery imports it", async () => {
    const p = await brainProject("PUSHC", "produto/C.md");
    const payload = push({ commits: [{ added: ["produto/C.md"], modified: [] }] });
    const broken = {
      headCommit: async () => SHA,
      readFile: async () => {
        throw new Error("GitHub down");
      },
    };
    const error = console.error;
    console.error = () => {};
    try {
      const failed = await deliver("push", payload, { id: "push-retry", client: broken });
      expect(failed.res.status).toBe(500);
    } finally {
      console.error = error;
    }
    const again = await deliver("push", payload, {
      id: "push-retry",
      client: github({ "produto/C.md": PLAN("Depois") }),
    });
    expect(again.json).toEqual({ duplicate: false, handled: "push.plans_imported:1" });
    expect(await testDb.db.select().from(tasks).where(eq(tasks.projectId, p.id))).toHaveLength(1);
  });

  it("a force-push without commits rereads the plan; a redelivery doesn't call GitHub", async () => {
    const p = await brainProject("PUSHE", "produto/E.md", "joaomarcosbc/forca-brain");
    const calls: string[] = [];
    const client = github({ "produto/E.md": PLAN("Forçada") }, calls);
    const payload = push({
      repository: { full_name: "joaomarcosbc/forca-brain", default_branch: "main" },
      forced: true,
      commits: [],
    });
    const first = await deliver("push", payload, { id: "forced-1", client });
    expect(first.json).toEqual({ duplicate: false, handled: "push.plans_imported:1" });
    expect(calls).toHaveLength(1);
    const again = await deliver("push", payload, { id: "forced-1", client });
    expect(again.json).toEqual({ duplicate: true, handled: "duplicate" });
    expect(calls).toHaveLength(1);
    expect(await testDb.db.select().from(tasks).where(eq(tasks.projectId, p.id))).toHaveLength(1);
  });

  it("a plan the import refuses is recorded in the project's history; the delivery succeeds", async () => {
    const p = await brainProject("PUSHD", "produto/D.md");
    const twice = `${PLAN("Uma")}\n### T0.1 — Outra\n`;
    const { json } = await deliver(
      "push",
      push({ commits: [{ added: [], modified: ["produto/D.md"] }] }),
      { client: github({ "produto/D.md": twice }) },
    );
    expect(json.handled).toBe("push.plans_imported:0,failed:1");
    const [failure] = await testDb.db
      .select()
      .from(activity)
      .where(eq(activity.projectId, p.id))
      .orderBy(sql`${activity.createdAt} desc`)
      .limit(1);
    expect(failure).toMatchObject({ action: "plan.import_failed", actorType: "github" });
    expect((failure.diff as { reason: string }).reason).toMatch(/T0\.1/);
    expect(await testDb.db.select().from(tasks).where(eq(tasks.projectId, p.id))).toEqual([]);
  });
});
