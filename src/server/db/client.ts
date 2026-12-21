import "server-only";

import { attachDatabasePool } from "@vercel/functions";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { databaseUrl } from "./env";
import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema>;
/** A transaction handle; services receive it from withTransaction (T0.4). */
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | Tx;

export function createDb(connectionString: string): { db: Database; pool: Pool } {
  const pool = new Pool({ connectionString, max: 10, idleTimeoutMillis: 5_000 });
  return { db: drizzle({ client: pool, schema }), pool };
}

// One pool per server instance. On Vercel (Fluid Compute), attachDatabasePool keeps the
// instance alive until idle connections are released.
const globalForDb = globalThis as unknown as { doozyDb?: { db: Database; pool: Pool } };

function instance() {
  if (!globalForDb.doozyDb) {
    globalForDb.doozyDb = createDb(databaseUrl());
    if (process.env.VERCEL) attachDatabasePool(globalForDb.doozyDb.pool);
  }
  return globalForDb.doozyDb;
}

export function getDb(): Database {
  return instance().db;
}
