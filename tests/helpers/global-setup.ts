import { runMigrations } from "@/server/db/migrate";

import { TEMPLATE_DB, urlFor, withAdmin } from "./db";

/** Rebuilds the migrated template database once per `vitest` run. */
export default async function setup() {
  await withAdmin(async (c) => {
    // Also drops databases left behind by an interrupted run.
    const { rows } = await c.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname LIKE 'doozy\\_test\\_%'",
    );
    for (const { datname } of rows)
      await c.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    await c.query(`CREATE DATABASE "${TEMPLATE_DB}"`);
  });
  await runMigrations(urlFor(TEMPLATE_DB));
}
