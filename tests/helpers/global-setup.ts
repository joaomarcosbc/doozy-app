import type { TestProject } from "vitest/node";

import { runMigrations } from "@/server/db/migrate";

import { TEST_DB_PREFIX, urlFor, withAdmin } from "./db";

declare module "vitest" {
  export interface ProvidedContext {
    testDbRun: string;
    testDbTemplate: string;
  }
}

/** Databases from runs that died more than this long ago are swept. */
const STALE_AFTER_SECONDS = 6 * 60 * 60;

/**
 * Builds a migrated template database for this `vitest` run. Names carry the run's start time,
 * so concurrent runs (another agent, watch mode) never touch each other's databases.
 */
export default async function setup(project: TestProject) {
  const run = `${Math.floor(Date.now() / 1000)}_${Math.random().toString(36).slice(2, 8)}`;
  const template = `${TEST_DB_PREFIX}${run}_tpl`;

  await withAdmin(async (c) => {
    const { rows } = await c.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
      [TEST_DB_PREFIX],
    );
    const now = Date.now() / 1000;
    for (const { datname } of rows) {
      const started = Number(datname.slice(TEST_DB_PREFIX.length).split("_")[0]);
      if (Number.isFinite(started) && now - started > STALE_AFTER_SECONDS) {
        await c.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
      }
    }
    await c.query(`CREATE DATABASE "${template}"`);
  });
  await runMigrations(urlFor(template));

  project.provide("testDbRun", run);
  project.provide("testDbTemplate", template);

  return async () => {
    await withAdmin(async (c) => {
      const { rows } = await c.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
        [`${TEST_DB_PREFIX}${run}_`],
      );
      for (const { datname } of rows)
        await c.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    });
  };
}
