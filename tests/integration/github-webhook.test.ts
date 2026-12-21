import { sign } from "@octokit/webhooks-methods";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity, githubDeliveries, githubInstallations } from "@/server/db/schema";
import type { GitHubAppClient } from "@/server/github/client";
import { syncFromGitHub } from "@/server/github/sync";
import { handleGitHubWebhook } from "@/server/github/webhook";
import { listGitHubInstallations } from "@/server/services/github";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const SECRET = "test-webhook-secret";
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };

let deliveries = 0;
async function deliver(
  event: string,
  payload: unknown,
  opts: { id?: string; secret?: string | null; signature?: string | null } = {},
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
    { db: () => testDb.db, secret: () => SECRET },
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
      expect(json).toEqual({ duplicate: false, handled: "recorded" });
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
