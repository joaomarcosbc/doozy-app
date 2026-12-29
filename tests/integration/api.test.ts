import { eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { apiRateLimits, brainHealthInputs, brainHealthRuns } from "@/server/db/schema";
import { createAgentToken, revokeAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const api = apiClient(() => testDb.db);
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };

let WRITE = "";
let READ = "";
let REVOKED = "";
let writeId = "";

beforeAll(async () => {
  const svc = { db: testDb.db, actor: JOAO };
  const w = await createAgentToken(svc, { name: "claude-code", scope: "write" });
  WRITE = w.value;
  writeId = w.token.id;
  READ = (await createAgentToken(svc, { name: "leitor", scope: "read" })).value;
  const r = await createAgentToken(svc, { name: "velho", scope: "write" });
  REVOKED = r.value;
  await revokeAgentToken(svc, r.token.id);
});

const post = (path: string, body: unknown, token = WRITE, headers: Record<string, string> = {}) =>
  api.call("POST", path, { token, body, headers });
const patch = (path: string, body: unknown, version?: number, token = WRITE) =>
  api.call("PATCH", path, {
    token,
    body,
    headers: version === undefined ? {} : { "if-match": String(version) },
  });

async function project(key: string) {
  const res = await post("/projects", { key, name: `Projeto ${key}` });
  expect(res.status).toBe(201);
  return res.body;
}

describe("auth, me and errors", () => {
  it("401 without a credential, with an unknown or a revoked token", async () => {
    for (const token of [undefined, "dz_nope", REVOKED]) {
      const res = await api.get("/me", token);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("unauthorized");
    }
  });

  it("me: the token's name and scope, or João's session", async () => {
    expect((await api.get("/me", READ)).body).toMatchObject({
      type: "agent",
      name: "leitor",
      scope: "read",
    });
    api.signIn({ id: "u-joao", name: "João" });
    try {
      expect((await api.get("/me")).body).toEqual({
        type: "user",
        id: "u-joao",
        name: "João",
        scope: null,
      });
    } finally {
      api.signIn(null);
    }
  });

  it("403 for a read token on any write, before anything happens", async () => {
    const res = await post("/projects", { key: "RDO", name: "Não" }, READ);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
    expect((await api.get("/projects/RDO", READ)).status).toBe(404);
  });

  it("422 for bad input: unknown fields or query, wrong type, malformed JSON", async () => {
    const unknown = await post("/projects", { key: "BAD", name: "x", owner: "eu" });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.code).toBe("validation_failed");
    expect((await api.call("GET", "/projects?nope=1", { token: WRITE })).status).toBe(422);
    const form = await api.call("POST", "/projects", {
      token: WRITE,
      raw: "key=BAD&name=x",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(form.status).toBe(422);
    const malformed = await api.call("POST", "/projects", {
      token: WRITE,
      raw: "{",
      headers: { "content-type": "application/json" },
    });
    expect(malformed.status).toBe(422);
    expect((await patch("/tasks/ABC-1", { title: "x" }, -1)).status).toBe(422); // If-Match
  });

  it("429 past 600 requests a minute for a token, with Retry-After", async () => {
    await testDb.db
      .insert(apiRateLimits)
      .values({ tokenId: writeId, windowStart: sql`date_trunc('minute', now())`, count: 600 })
      .onConflictDoUpdate({
        target: [apiRateLimits.tokenId, apiRateLimits.windowStart],
        set: { count: 600 },
      });
    const res = await api.get("/me", WRITE);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("rate_limited");
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    await testDb.db.delete(apiRateLimits);
    expect((await api.get("/me", WRITE)).status).toBe(200);
  });
});

describe("projects and columns", () => {
  it("create, read by old key, edit with If-Match, archive", async () => {
    const created = await project("PJA");
    expect(created.columns.map((c: { status: string }) => c.status)).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "review",
      "done",
    ]);
    expect(
      (await api.get("/projects", READ)).body.data.some((p: { key: string }) => p.key === "PJA"),
    ).toBe(true);

    const renamed = await patch(
      "/projects/PJA",
      { key: "PJB", description: "novo" },
      created.version,
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({
      key: "PJB",
      description: "novo",
      version: created.version + 1,
    });
    expect(renamed.headers.get("etag")).toBe(`"${created.version + 1}"`);
    expect((await api.get("/projects/pja", READ)).body.key).toBe("PJB"); // old key, any case

    const stale = await patch("/projects/PJB", { name: "x" }, created.version);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: "version_conflict" });
    expect(stale.body.error.details.current).toMatchObject({ key: "PJB" });

    const archived = await api.call("POST", "/projects/PJB/archive", { token: WRITE });
    expect(archived.body.archived_at).not.toBeNull();
    expect(
      (await api.get("/projects?archived=true", READ)).body.data.map((p: { key: string }) => p.key),
    ).toContain("PJB");
    await api.call("POST", "/projects/PJB/unarchive", { token: WRITE });

    const history = await api.get("/projects/PJB/activity?limit=2", READ);
    expect(history.body.data.map((a: { action: string }) => a.action)).toEqual([
      "project.unarchived",
      "project.archived",
    ]);
    expect(history.body.data[0].actor).toMatchObject({ type: "agent", name: "claude-code" });
    expect(history.body.next_cursor).toEqual(expect.any(String));
    const next = await api.get(
      `/projects/PJB/activity?limit=2&cursor=${history.body.next_cursor}`,
      READ,
    );
    expect(next.body.data[0].action).toBe("project.updated");

    expect((await api.get("/projects/NOPE", READ)).status).toBe(404);
    expect((await post("/projects", { key: "PJB", name: "Repetida" })).status).toBe(409);
  });

  it("columns: add, rename, reorder, delete; another project's column is 404", async () => {
    const p = await project("CLA");
    const other = await project("CLB");
    const added = await post("/projects/CLA/columns", { name: "QA", status: "review" });
    expect(added.status).toBe(201);
    const renamed = await patch(
      `/projects/CLA/columns/${added.body.id}`,
      { name: "Testes" },
      added.body.version,
    );
    expect(renamed.body.name).toBe("Testes");
    expect((await patch(`/projects/CLB/columns/${added.body.id}`, { name: "x" })).status).toBe(404);

    const ids = (await api.get("/projects/CLA/columns", READ)).body.data.map(
      (c: { id: string }) => c.id,
    );
    const reordered = await api.call("PUT", "/projects/CLA/columns/order", {
      token: WRITE,
      body: { column_ids: [...ids].reverse() },
    });
    expect(reordered.body.data.map((c: { id: string }) => c.id)).toEqual([...ids].reverse());

    const gone = await api.call("DELETE", `/projects/CLA/columns/${added.body.id}`, {
      token: WRITE,
      headers: { "if-match": String(renamed.body.version) },
    });
    expect(gone.status).toBe(204);
    // The last column of a status can't go.
    const backlog = p.columns.find((c: { status: string }) => c.status === "backlog");
    const refused = await api.call("DELETE", `/projects/CLA/columns/${backlog.id}`, {
      token: WRITE,
    });
    expect(refused.status).toBe(409);
    void other;
  });
});

describe("tasks", () => {
  it("POST /tasks repeated with the same Idempotency-Key creates one card", async () => {
    await project("IDA");
    const headers = { "idempotency-key": "criar-1" };
    const first = await post("/tasks", { project: "IDA", title: "Uma vez" }, WRITE, headers);
    expect(first.status).toBe(201);
    const again = await post("/tasks", { project: "IDA", title: "Uma vez" }, WRITE, headers);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    // Concurrent repeats: still one.
    const both = await Promise.all([
      post("/tasks", { project: "IDA", title: "Corrida" }, WRITE, { "idempotency-key": "criar-2" }),
      post("/tasks", { project: "IDA", title: "Corrida" }, WRITE, { "idempotency-key": "criar-2" }),
    ]);
    expect(both[0].body.id).toBe(both[1].body.id);
    // The same key for something else is refused.
    const reused = await post("/tasks", { project: "IDA", title: "Outra" }, WRITE, headers);
    expect(reused.status).toBe(409);
    expect(reused.body.error.details.reason).toBe("idempotency_key_reused");

    const list = await api.get("/tasks?project=IDA", READ);
    expect(list.body.data.map((t: { title: string }) => t.title).sort()).toEqual([
      "Corrida",
      "Uma vez",
    ]);
  });

  it("create, read, edit, move, archive and delete a card", async () => {
    const p = await project("TKA");
    const created = await post("/tasks", {
      project: "TKA",
      title: "Parser",
      status: "todo",
      priority: "high",
      due_date: "2030-01-10",
      labels: ["bug"],
      description_md: "**sim**",
    });
    expect(created.body).toMatchObject({
      ref: "TKA-1",
      url: "http://doozy.test/projects/TKA/tasks/1",
      status: "todo",
      labels: ["bug"],
      project: { key: "TKA" },
    });
    expect((await api.get("/tasks/tka-1", READ)).body.id).toBe(created.body.id);
    expect((await api.get(`/tasks/${created.body.id}`, READ)).body.ref).toBe("TKA-1");

    const edited = await patch(
      "/tasks/TKA-1",
      { title: "Parser do plano", blocked: true, blocked_reason: "PRD" },
      created.body.version,
    );
    expect(edited.body).toMatchObject({
      title: "Parser do plano",
      blocked: true,
      blocked_reason: "PRD",
    });
    expect((await patch("/tasks/TKA-1", { title: "x" }, created.body.version)).status).toBe(409);
    expect((await patch("/tasks/TKA-1", { blocked: true, blocked_reason: null })).status).toBe(422);

    const second = await post("/tasks", {
      project: "TKA",
      title: "Segundo",
      status: "in_progress",
    });
    const moved = await api.call("POST", "/tasks/TKA-1/move", {
      token: WRITE,
      body: { status: "in_progress", before_id: second.body.id },
    });
    expect(moved.body).toMatchObject({ status: "in_progress", column: { name: "Fazendo" } });
    const doing = (await api.get("/tasks?project=TKA&status=in_progress", READ)).body.data;
    expect(doing).toHaveLength(2);
    const review = p.columns.find((c: { status: string }) => c.status === "review");
    const toColumn = await api.call("POST", "/tasks/TKA-2/move", {
      token: WRITE,
      body: { column_id: review.id },
    });
    expect(toColumn.body.status).toBe("review");
    expect(
      (
        await api.call("POST", "/tasks/TKA-2/move", {
          token: WRITE,
          body: { status: "done", column_id: review.id },
        })
      ).status,
    ).toBe(422);

    const archived = await api.call("POST", "/tasks/TKA-1/archive", { token: WRITE });
    expect(archived.body.archived_at).not.toBeNull();
    expect((await api.get("/tasks?project=TKA", READ)).body.data).toHaveLength(1);
    expect((await api.get("/tasks?project=TKA&archived=only", READ)).body.data).toHaveLength(1);
    await api.call("POST", "/tasks/TKA-1/unarchive", { token: WRITE });

    expect((await api.call("DELETE", "/tasks/TKA-2", { token: WRITE })).status).toBe(204);
    expect((await api.get("/tasks/TKA-2", READ)).status).toBe(404);
    expect((await api.get("/tasks/NOPE-1", READ)).status).toBe(404);

    const history = await api.get("/tasks/TKA-1/activity", READ);
    expect(history.body.data.map((a: { action: string }) => a.action)).toContain("task.moved");
    expect(
      history.body.data.every((a: { actor: { name: string } }) => a.actor.name === "claude-code"),
    ).toBe(true);
  });

  it("Inbox: capture without a project, triage one or several", async () => {
    await project("INA");
    const loose = await post("/tasks", { title: "ideia" });
    expect(loose.body).toMatchObject({ project: null, ref: `INBOX-${loose.body.inbox_number}` });
    expect(loose.body.url).toBe(`http://doozy.test/inbox/${loose.body.inbox_number}`);
    expect(
      (await api.get("/tasks?inbox=true", READ)).body.data.some(
        (t: { id: string }) => t.id === loose.body.id,
      ),
    ).toBe(true);
    const triaged = await api.call("POST", `/tasks/${loose.body.ref}/triage`, {
      token: WRITE,
      body: { project: "INA" },
    });
    expect(triaged.body).toMatchObject({ ref: "INA-1", status: "backlog" });
    expect(
      (await api.call("POST", "/tasks/INA-1/triage", { token: WRITE, body: { project: "INA" } }))
        .status,
    ).toBe(409);

    const a = await post("/tasks", { title: "a" });
    const b = await post("/tasks", { title: "b" });
    const batch = await post("/tasks/triage", { tasks: [a.body.id, b.body.ref], project: "INA" });
    expect(batch.body.data.map((t: { ref: string }) => t.ref)).toEqual(["INA-2", "INA-3"]);
  });

  it("filters and pages: project, status, priority, label, q, due_before, blocked", async () => {
    await project("FLA");
    const make = (title: string, extra: Record<string, unknown> = {}) =>
      post("/tasks", { project: "FLA", title, ...extra });
    await make("Migração do banco", { priority: "urgent", labels: ["infra"] });
    await make("Relatório", { due_date: "2030-01-05" });
    await make("Bloqueado", { due_date: "2030-02-01" });
    await patch("/tasks/FLA-3", { blocked: true, blocked_reason: "esperando" });
    const titles = async (query: string) =>
      (await api.get(`/tasks?project=FLA&${query}`, READ)).body.data.map(
        (t: { title: string }) => t.title,
      );
    expect(await titles("priority=urgent")).toEqual(["Migração do banco"]);
    expect(await titles("label=INFRA")).toEqual(["Migração do banco"]);
    expect(await titles("q=migracao")).toEqual(["Migração do banco"]);
    expect(await titles("due_before=2030-01-31")).toEqual(["Relatório"]);
    expect(await titles("blocked=true")).toEqual(["Bloqueado"]);
    expect((await api.get("/tasks?status=nope", READ)).status).toBe(422);

    const seen: string[] = [];
    let next: string | null = null;
    do {
      const page = await api.get(
        `/tasks?project=FLA&limit=2${next ? `&cursor=${next}` : ""}`,
        READ,
      );
      seen.push(...page.body.data.map((t: { title: string }) => t.title));
      next = page.body.next_cursor;
    } while (next);
    expect(seen).toEqual(["Bloqueado", "Relatório", "Migração do banco"]);
    expect((await api.get("/tasks?cursor=lixo", READ)).status).toBe(422);
  });
});

describe("comments and checklist", () => {
  it("comments: add, list, edit own only, delete", async () => {
    await project("CMA");
    await post("/tasks", { project: "CMA", title: "conversa" });
    const mine = await post("/tasks/CMA-1/comments", { body_md: "do **agente**" });
    expect(mine.status).toBe(201);
    expect(mine.body.author).toMatchObject({ type: "agent", name: "claude-code" });
    expect((await api.get("/tasks/CMA-1/comments", READ)).body.data).toHaveLength(1);

    api.signIn({ id: "u-joao", name: "João" });
    try {
      const notMine = await api.call("PATCH", `/tasks/CMA-1/comments/${mine.body.id}`, {
        body: { body_md: "x" },
      });
      expect(notMine.status).toBe(403);
    } finally {
      api.signIn(null);
    }
    const edited = await patch(
      `/tasks/CMA-1/comments/${mine.body.id}`,
      { body_md: "corrigido" },
      mine.body.version,
    );
    expect(edited.body).toMatchObject({ body_md: "corrigido" });
    expect(edited.body.edited_at).not.toBeNull();
    expect((await patch(`/tasks/CMA-1/comments/${mine.body.id}`, { body_md: "y" }, 1)).status).toBe(
      409,
    );
    await post("/tasks", { project: "CMA", title: "outro" });
    expect((await patch(`/tasks/CMA-2/comments/${mine.body.id}`, { body_md: "y" })).status).toBe(
      404,
    );
    expect(
      (await api.call("DELETE", `/tasks/CMA-1/comments/${mine.body.id}`, { token: WRITE })).status,
    ).toBe(204);
    expect((await api.get("/tasks/CMA-1/comments", READ)).body.data).toEqual([]);
  });

  it("checklist: add, tick, reorder, remove", async () => {
    await project("CKA");
    await post("/tasks", { project: "CKA", title: "passos" });
    const one = await post("/tasks/CKA-1/checklist", { text: "um" });
    const two = await post("/tasks/CKA-1/checklist", { text: "dois" });
    expect(one.status).toBe(201);
    const ticked = await patch(
      `/tasks/CKA-1/checklist/${one.body.id}`,
      { done: true },
      one.body.version,
    );
    expect(ticked.body.done).toBe(true);
    const order = await api.call("PUT", "/tasks/CKA-1/checklist/order", {
      token: WRITE,
      body: { item_ids: [two.body.id, one.body.id] },
    });
    expect(order.body.data.map((i: { text: string }) => i.text)).toEqual(["dois", "um"]);
    expect(
      (await api.call("DELETE", `/tasks/CKA-1/checklist/${two.body.id}`, { token: WRITE })).status,
    ).toBe(204);
    expect(
      (await api.get("/tasks/CKA-1/checklist", READ)).body.data.map(
        (i: { text: string }) => i.text,
      ),
    ).toEqual(["um"]);
    expect((await api.get("/tasks/CKA-1", READ)).body.checklist).toHaveLength(1);
  });
});

describe("labels, today and search", () => {
  it("labels, today and search answer in their documented shapes", async () => {
    await project("LTA");
    await post("/tasks", {
      project: "LTA",
      title: "Migração urgente",
      labels: ["Cliente"],
      status: "in_progress",
    });
    expect((await api.get("/labels?project=LTA", READ)).body.data).toEqual([
      expect.objectContaining({ name: "Cliente", project_key: "LTA" }),
    ]);
    expect((await api.get("/labels?project=NOPE", READ)).status).toBe(404);

    const today = await api.get("/today", READ);
    const group = today.body.groups.find(
      (g: { project: { key: string } | null }) => g.project?.key === "LTA",
    );
    expect(group.items[0]).toMatchObject({ ref: "LTA-1", reasons: ["in_progress"] });

    const found = await api.get("/search?q=migracao&project=LTA", READ);
    expect(found.body.data[0]).toMatchObject({ ref: "LTA-1", title: "Migração urgente" });
    const exact = await api.get("/search?q=lta-1", READ);
    expect(exact.body.data[0]).toMatchObject({ ref: "LTA-1", exact: true });
  });
});

describe("review fixes", () => {
  it("the board shows card order; after_id / before_id move by it", async () => {
    await project("BRA");
    for (const title of ["a", "b", "c"]) await post("/tasks", { project: "BRA", title });
    const board = async () =>
      (await api.get("/projects/BRA/board", READ)).body.columns
        .find((c: { status: string }) => c.status === "backlog")
        .cards.map((t: { title: string }) => t.title);
    expect(await board()).toEqual(["a", "b", "c"]);
    const cards = (await api.get("/projects/BRA/board", READ)).body.columns[0].cards;
    await api.call("POST", "/tasks/BRA-3/move", {
      token: WRITE,
      body: {
        column_id: (await api.get("/projects/BRA", READ)).body.columns[0].id,
        before_id: cards[0].id,
      },
    });
    expect(await board()).toEqual(["c", "a", "b"]);
  });

  it("409 carries the current resource in the API's shape", async () => {
    await project("VCA");
    const task = await post("/tasks", { project: "VCA", title: "v1", labels: ["x"] });
    await patch("/tasks/VCA-1", { title: "v2" }, task.body.version);
    const stale = await patch("/tasks/VCA-1", { title: "v3" }, task.body.version);
    expect(stale.status).toBe(409);
    const current = stale.body.error.details.current;
    expect(current).toMatchObject({
      ref: "VCA-1",
      title: "v2",
      labels: ["x"],
      version: task.body.version + 1,
    });
    expect(current.descriptionMd).toBeUndefined();
    expect(current.description_md).toBe("");

    const item = await post("/tasks/VCA-1/checklist", { text: "um" });
    await patch(`/tasks/VCA-1/checklist/${item.body.id}`, { done: true }, item.body.version);
    const gone = await api.call("DELETE", `/tasks/VCA-1/checklist/${item.body.id}`, {
      token: WRITE,
      headers: { "if-match": String(item.body.version) },
    });
    expect(gone.status).toBe(409);
    expect(gone.body.error.details.current).toMatchObject({ id: item.body.id, done: true });
  });

  it("validation paths in the wire's names; repeated params, stray If-Match, unknown project", async () => {
    await project("VPA");
    await post("/tasks", { project: "VPA", title: "t" });
    const blocked = await patch("/tasks/VPA-1", { blocked: true });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details.issues[0].path).toBe("body.blocked_reason");
    expect((await api.get("/tasks?status=todo&status=backlog", READ)).status).toBe(422);
    const stray = await api.call("PUT", "/tasks/VPA-1/checklist/order", {
      token: WRITE,
      body: { item_ids: [] },
      headers: { "if-match": "1" },
    });
    expect(stray.status).toBe(422);
    expect(stray.body.error.details.issues[0].path).toBe("If-Match");
    expect((await api.get("/tasks?project=NOPE", READ)).status).toBe(404);
  });

  it("the same Idempotency-Key with the same body in another key order replays", async () => {
    await project("IKA");
    const h = { "idempotency-key": "ordem" };
    const first = await post("/tasks", { title: "a", project: "IKA" }, WRITE, h);
    const again = await post("/tasks", { project: "IKA", title: "a" }, WRITE, h);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.body.id).toBe(first.body.id);
  });

  it("session writes from another site are refused", async () => {
    api.signIn({ id: "u-joao", name: "João" });
    try {
      const cross = await api.call("POST", "/projects", {
        body: { key: "XSA", name: "x" },
        headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
      });
      expect(cross.status).toBe(403);
      const same = await api.call("POST", "/projects", {
        body: { key: "XSA", name: "x" },
        headers: { "sec-fetch-site": "same-origin", origin: "http://doozy.test" },
      });
      expect(same.status).toBe(201);
    } finally {
      api.signIn(null);
    }
  });
});

describe("brain-sync", () => {
  const PLAN = [
    "# Plano",
    "",
    "## FASE 0 — Base",
    "",
    "### T0.1 — Primeira",
    "**Depende de:** —",
    "**Prompt:**",
    "> Faça a primeira.",
    "",
    "**Critérios de aceite:**",
    "- [ ] Feita.",
    "",
  ].join("\n");

  it("imports an uploaded plan; the same plan again changes nothing", async () => {
    await project("BSY");
    const first = await post("/projects/BSY/brain-sync", { plan: PLAN, commit_sha: "abc1234" });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      source: "upload",
      commit_sha: "abc1234",
      created: 1,
      updated: 0,
      actor: { type: "agent", name: "claude-code" },
      warnings: [],
    });
    const again = await post("/projects/BSY/brain-sync", { plan: PLAN });
    expect(again.body).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    const board = await api.get("/projects/BSY/board", READ);
    expect(board.body.columns[0].cards.map((c: { title: string }) => c.title)).toEqual([
      "T0.1 — Primeira",
    ]);
  });

  it("refuses a plan with repeated refs, a read token and unknown fields", async () => {
    await project("BSZ");
    const twice = `${PLAN}\n### T0.1 — De novo\n`;
    const dup = await post("/projects/BSZ/brain-sync", { plan: twice });
    expect(dup.status).toBe(422);
    expect(dup.body.error.code).toBe("validation_failed");
    expect((await post("/projects/BSZ/brain-sync", { plan: PLAN }, READ)).status).toBe(403);
    expect((await post("/projects/BSZ/brain-sync", { plan: PLAN, extra: 1 })).status).toBe(422);
    expect((await post("/projects/NOPE/brain-sync", { plan: PLAN })).status).toBe(404);
  });

  it("takes the questions and decisions too, listed by GET /questions (T2.7)", async () => {
    await project("BSQ");
    const questions = [
      "## Antes",
      "",
      "| # | Pergunta | Quem | Resposta |",
      "|---|---|---|---|",
      "| P1 | Qual **cor**? | J/M | |",
      "| P2 | Qual tamanho? | M | |",
      "| P3 | Onde? | J | **Parcial:** no fundo |",
      "| P4 | Quando? | J | Amanhã |",
    ].join("\n");
    const decisions =
      "| Data | Decisão | ADR |\n|---|---|---|\n| 02/12/2026 | Azul | [ADR-1](adr/1.md) |";
    const plan = PLAN.replace("- [ ] Feita.", "- [ ] Feita.\n\n> ⚠️ **PENDÊNCIA:** P1.");
    const res = await post("/projects/BSQ/brain-sync", { plan, questions, decisions });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ question_count: 4, decision_count: 1 });

    const mine = await api.get("/questions?project=BSQ&waiting_on=J", READ);
    expect(mine.status).toBe(200);
    expect(mine.body.data.map((q: { ref: string; state: string }) => [q.ref, q.state])).toEqual([
      ["P1", "open"],
      ["P3", "partial"],
    ]);
    expect(mine.body.data[0]).toMatchObject({
      project: { key: "BSQ" },
      group: "Antes",
      question_md: "Qual **cor**?",
      who: "J/M",
      waiting_on: ["J", "M"],
      answer_md: null,
      url: "http://doozy.test/projects/BSQ/questions#P1",
      cited_by: [{ ref: "BSQ-1", url: "http://doozy.test/projects/BSQ/tasks/1" }],
    });
    const all = await api.get("/questions?project=BSQ&state=all", READ);
    expect(all.body.data).toHaveLength(4);
    expect(all.body.data[3].url).toBe("http://doozy.test/projects/BSQ/questions?state=all#P4");
    expect((await api.get("/questions?state=nope", READ)).status).toBe(422);
    expect((await api.get("/questions?project=NOPE", READ)).status).toBe(404);

    // A later upload with only the plan keeps them.
    const again = await post("/projects/BSQ/brain-sync", { plan });
    expect(again.body).toMatchObject({ question_count: null, decision_count: null });
    expect((await api.get("/questions?project=BSQ", READ)).body.data).toHaveLength(3);
  });

  it("takes the brain files for the health rules (T3.2), keeping only ADR headers", async () => {
    const p = await project("BSH");
    await testDb.db.execute(
      sql`UPDATE projects SET brain_source = 'upload', plan_path = 'plano.md', decisions_path = 'decisoes.md' WHERE id = ${p.id}`,
    );
    const res = await post("/projects/BSH/brain-sync", {
      plan: PLAN,
      brain_files: {
        files: [
          { path: "AGENTS.md", exists: false },
          { path: "README.md", exists: true },
          { path: "decisoes.md", exists: true },
          { path: "plano.md", exists: true },
          { path: "outro.md", exists: false },
        ],
        adr_dir: "arquitetura/adr",
        adrs: [
          {
            path: "arquitetura/adr/0001-x.md",
            head: "# ADR-0001 — X\n\n- **Status:** Proposto\n- **Data:** 01/10/2026\n\nTexto que não fica.",
          },
        ],
      },
    });
    expect(res.status).toBe(200);
    const [inputs] = await testDb.db
      .select()
      .from(brainHealthInputs)
      .where(eq(brainHealthInputs.projectId, p.id));
    expect(inputs.filesSource).toBe("upload");
    expect(inputs.files?.map((f) => f.path)).toEqual([
      "AGENTS.md",
      "README.md",
      "decisoes.md",
      "plano.md",
    ]);
    expect(inputs.adrs).toEqual([
      {
        path: "arquitetura/adr/0001-x.md",
        title: "ADR-0001 — X",
        status: "Proposto",
        date: "2026-10-01",
      },
    ]);
    // The import ran the rules with them.
    const [run] = await testDb.db
      .select()
      .from(brainHealthRuns)
      .where(eq(brainHealthRuns.projectId, p.id));
    const missing = run.results.find((r) => r.rule === "missing_files")!;
    expect(missing.status).toBe("error");
    expect(missing.findings.map((f) => f.message)).toEqual(["AGENTS.md não está no brain."]);
    expect(run.results.find((r) => r.rule === "adr_proposed_stale")!.status).toBe("warning");
  });

  it("refuses an upload for a project whose brain is on GitHub", async () => {
    const p = await project("BSG");
    await testDb.db.execute(
      sql`UPDATE projects SET brain_source = 'github', brain_repo = 'acme/brain', plan_path = 'p.md' WHERE id = ${p.id}`,
    );
    const res = await post("/projects/BSG/brain-sync", { plan: PLAN });
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("brain_on_github");
  });
});
