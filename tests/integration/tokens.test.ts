import { and, eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { hashAgentToken } from "@/server/auth/agent-token";
import { actorFromHeaders } from "@/server/auth/request-actor";
import { activity, agentTokens, projects } from "@/server/db/schema";
import { toErrorResponse } from "@/server/http/errors";
import { requireUserActor } from "@/server/services/access";
import type { ServiceContext } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import { createProject, updateProject } from "@/server/services/projects";
import {
  authenticateAgentToken,
  createAgentToken,
  listAgentTokens,
  revokeAgentToken,
} from "@/server/services/tokens";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = (actor: Actor = JOAO): ServiceContext => ({ db: testDb.db, actor });

/** What a request with this Authorization header resolves to; the session is always João. */
const actorFor = (authorization?: string) =>
  actorFromHeaders(new Headers(authorization ? { authorization } : {}), {
    db: () => testDb.db,
    sessionUser: async () => ({ id: JOAO.id, name: JOAO.name }),
  });

async function caught(promise: Promise<unknown>): Promise<DomainError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  return error as DomainError;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createAgentToken", () => {
  it("returns the value once and stores only its SHA-256 and last 4 characters", async () => {
    const { token, value } = await createAgentToken(svc(), { name: " Notebook ", scope: "read" });
    expect(value).toMatch(/^dz_[0-9A-Za-z]{43}$/);
    expect(token).toMatchObject({ name: "Notebook", scope: "read", last4: value.slice(-4) });
    expect(token).not.toHaveProperty("tokenHash");

    const [row] = await testDb.db.select().from(agentTokens).where(eq(agentTokens.id, token.id));
    expect(row.tokenHash).toBe(hashAgentToken(value));
    expect(row.lastUsedAt).toBeNull();

    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.entityId, token.id), eq(activity.action, "token.created")));
    expect(entry).toMatchObject({
      actorType: "user",
      actorName: "João",
      entityType: "agent_token",
      diff: { name: "Notebook", scope: "read" },
    });
  });

  it("validates the input", async () => {
    const error = await caught(createAgentToken(svc(), { name: "", scope: "read" }));
    expect(error.code).toBe("validation_failed");
    const bad = await caught(
      createAgentToken(svc(), { name: "x", scope: "admin" as unknown as "read" }),
    );
    expect(bad.code).toBe("validation_failed");
  });
});

describe("token management is João's session only", () => {
  it("refuses agents, even with a write token, and internal actors", async () => {
    const { token, value } = await createAgentToken(svc(), { name: "Writer", scope: "write" });
    const agent = await authenticateAgentToken(testDb.db, value);
    const system: Actor = { type: "system", id: "system", name: "Doozy" };
    for (const actor of [agent, system]) {
      expect((await caught(createAgentToken(svc(actor), { name: "x", scope: "write" }))).code).toBe(
        "forbidden",
      );
      expect((await caught(listAgentTokens(svc(actor)))).code).toBe("forbidden");
      expect((await caught(revokeAgentToken(svc(actor), token.id))).code).toBe("forbidden");
    }
  });
});

describe("authentication (getActor with Authorization: Bearer)", () => {
  it("resolves a token to an agent actor named after the token", async () => {
    const { token, value } = await createAgentToken(svc(), {
      name: "Claude Code — notebook",
      scope: "write",
    });
    expect(await actorFor(`Bearer ${value}`)).toEqual({
      type: "agent",
      id: token.id,
      name: "Claude Code — notebook",
      scope: "write",
    });
  });

  it("falls back to the session only when there is no Authorization header", async () => {
    expect(await actorFor()).toMatchObject({ type: "user", id: JOAO.id });
    // Credentials we can't accept are refused, never swapped for the cookie.
    expect(await actorFor("Bearer dz_unknown")).toBeNull();
    expect(await actorFor(`Bearer dz_${"0".repeat(43)}`)).toBeNull();
    expect(await actorFor("Basic dXNlcjpwYXNz")).toBeNull();
  });

  it("a revoked token answers 401, immediately", async () => {
    const { token, value } = await createAgentToken(svc(), { name: "Short-lived", scope: "write" });
    expect(await actorFor(`Bearer ${value}`)).toMatchObject({ type: "agent" });

    const revoked = await revokeAgentToken(svc(), token.id);
    expect(revoked.revokedAt).toBeInstanceOf(Date);

    // The very next request is refused: nothing caches a token between requests.
    expect(await actorFor(`Bearer ${value}`)).toBeNull();
    const error = await caught(authenticateAgentToken(testDb.db, value));
    expect(error.code).toBe("unauthorized");
    expect(toErrorResponse(error).status).toBe(401);

    expect((await listAgentTokens(svc())).map((t) => t.id)).not.toContain(token.id);
    const entries = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.entityId, token.id), eq(activity.action, "token.revoked")));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actorType: "user", diff: { name: "Short-lived" } });

    // Revoking again changes nothing and records nothing.
    await revokeAgentToken(svc(), token.id);
    const again = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.entityId, token.id), eq(activity.action, "token.revoked")));
    expect(again).toHaveLength(1);
  });

  it("revoking an unknown token is not_found", async () => {
    expect((await caught(revokeAgentToken(svc(), crypto.randomUUID()))).code).toBe("not_found");
    expect((await caught(revokeAgentToken(svc(), "not-a-uuid"))).code).toBe("not_found");
  });

  it("updates last_used_at at most once per minute", async () => {
    const { token, value } = await createAgentToken(svc(), { name: "Busy", scope: "read" });
    const lastUsed = async () =>
      (
        await testDb.db
          .select({ at: agentTokens.lastUsedAt })
          .from(agentTokens)
          .where(eq(agentTokens.id, token.id))
      )[0].at;

    await authenticateAgentToken(testDb.db, value);
    const first = await lastUsed();
    expect(first).toBeInstanceOf(Date);

    await authenticateAgentToken(testDb.db, value);
    await Promise.all([1, 2, 3].map(() => authenticateAgentToken(testDb.db, value)));
    expect(await lastUsed()).toEqual(first);

    // A minute later, the next request writes it again.
    await testDb.db
      .update(agentTokens)
      .set({ lastUsedAt: sql`now() - interval '61 seconds'` })
      .where(eq(agentTokens.id, token.id));
    const old = await lastUsed();
    await authenticateAgentToken(testDb.db, value);
    expect((await lastUsed())!.getTime()).toBeGreaterThan(old!.getTime());
  });
});

describe("scope checks in the service layer", () => {
  it("a read token trying to write gets 403, and nothing is written", async () => {
    const { value } = await createAgentToken(svc(), { name: "Reader", scope: "read" });
    const reader = (await actorFor(`Bearer ${value}`))!;
    const before = await testDb.db.select().from(activity);

    const error = await caught(createProject(svc(reader), { key: "RDO", name: "Read only" }));
    expect(error.code).toBe("forbidden");
    expect(toErrorResponse(error).status).toBe(403);
    expect(await testDb.db.select().from(projects).where(eq(projects.key, "RDO"))).toHaveLength(0);
    expect(await testDb.db.select().from(activity)).toHaveLength(before.length);

    await createProject(svc(), { key: "RDP", name: "Existing" });
    expect((await caught(updateProject(svc(reader), "RDP", { name: "Nope" }))).code).toBe(
      "forbidden",
    );
  });

  it("deleting a project requires João: requireUserActor refuses any token", async () => {
    const { value } = await createAgentToken(svc(), { name: "Writer", scope: "write" });
    const writer = (await actorFor(`Bearer ${value}`))!;
    expect(() => requireUserActor(svc(writer))).toThrow(DomainError);
    expect(() => requireUserActor(svc())).not.toThrow();
  });

  it("the token name is the actor in history", async () => {
    const { token, value } = await createAgentToken(svc(), {
      name: "Claude Code — notebook",
      scope: "write",
    });
    const agent = (await actorFor(`Bearer ${value}`))!;
    const project = await createProject(svc(agent), { key: "AGT", name: "By an agent" });
    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.entityId, project.id), eq(activity.action, "project.created")));
    expect(entry).toMatchObject({
      actorType: "agent",
      actorId: token.id,
      actorName: "Claude Code — notebook",
    });
  });
});

describe("the plaintext token is stored and logged nowhere", () => {
  it("is absent from every table and every log line", async () => {
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
      });
    }

    // The whole lifecycle: create, use (read and write), fail a write, revoke, get refused.
    const { token, value } = await createAgentToken(svc(), { name: "Leak check", scope: "write" });
    const agent = (await actorFor(`Bearer ${value}`))!;
    await createProject(svc(agent), { key: "LEAK", name: "Leak" });
    const failure = await caught(createProject(svc(agent), { key: "LEAK", name: "Duplicate" }));
    toErrorResponse(failure);
    toErrorResponse(new Error(`unexpected failure`));
    await revokeAgentToken(svc(), token.id);
    await actorFor(`Bearer ${value}`);

    const secretPart = value.slice(3); // the random body, with or without the prefix
    const tables = await testDb.db.execute<{ table_name: string }>(sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `);
    expect(tables.rows.length).toBeGreaterThan(5);
    for (const { table_name } of tables.rows) {
      const rows = await testDb.db.execute<{ row: string }>(
        sql`SELECT row_to_json(t)::text AS row FROM ${sql.identifier(table_name)} t`,
      );
      for (const { row } of rows.rows) {
        expect(row, `table ${table_name}`).not.toContain(secretPart);
      }
    }
    for (const line of logged) expect(line).not.toContain(secretPart);
  });
});
