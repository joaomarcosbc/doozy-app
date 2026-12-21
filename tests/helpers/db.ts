/**
 * Integration-test databases. globalSetup migrates a template database once per run;
 * each test file gets a fresh copy (CREATE DATABASE … TEMPLATE), which takes milliseconds.
 *
 *   const testDb = setupTestDb();          // at the top of a test file
 *   it("…", async () => { await testDb.db.insert(…) });
 */
import { randomBytes } from "node:crypto";

import { Client } from "pg";
import { afterAll, beforeAll, inject } from "vitest";

import { createDb, type Database } from "@/server/db/client";

export const TEST_DB_PREFIX = "doozy_test_";

/** Admin connection to the test server (its own maintenance database). */
export function adminUrl(): string {
  return process.env.TEST_DATABASE_URL ?? "postgres://doozy:doozy@127.0.0.1:55432/postgres";
}

export function urlFor(database: string): string {
  const url = new URL(adminUrl());
  url.pathname = `/${database}`;
  return url.toString();
}

export async function withAdmin<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: adminUrl() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export function setupTestDb() {
  const name = `${TEST_DB_PREFIX}${inject("testDbRun")}_${randomBytes(4).toString("hex")}`;
  const handle = {} as { db: Database; url: string };
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    await withAdmin((c) =>
      c.query(`CREATE DATABASE "${name}" TEMPLATE "${inject("testDbTemplate")}"`),
    );
    handle.url = urlFor(name);
    const { db, pool } = createDb(handle.url);
    handle.db = db;
    close = () => {
      // DROP … WITH (FORCE) below ends any connection a test left checked out; that "terminating
      // connection" error is expected here and must not surface as an unhandled error.
      pool.on("error", () => {});
      return pool.end();
    };
  });

  afterAll(async () => {
    await close?.();
    await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  });

  return handle;
}
