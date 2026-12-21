import { afterEach, describe, expect, it, vi } from "vitest";

import { assertLocalDatabase, databaseUrl, isLocalDatabase } from "@/server/db/env";

const NEON = "postgres://u:p@ep-x-pooler.c-1.us-east-1.aws.neon.tech/neondb?sslmode=require";

afterEach(() => vi.unstubAllEnvs());

describe("database URL guard", () => {
  it("knows local hosts", () => {
    expect(isLocalDatabase("postgres://doozy:doozy@127.0.0.1:55432/doozy")).toBe(true);
    expect(isLocalDatabase("postgres://u@localhost/db")).toBe(true);
    expect(isLocalDatabase(NEON)).toBe(false);
  });

  it("refuses a remote database in development unless allowed", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DATABASE_URL", NEON);
    expect(() => databaseUrl()).toThrow(/not a local database/);
    vi.stubEnv("ALLOW_REMOTE_DATABASE", "1");
    expect(databaseUrl()).toBe(NEON);
  });

  it("uses the configured URL in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", NEON);
    expect(databaseUrl()).toBe(NEON);
  });

  it("names the host but never the credentials", () => {
    expect(() => assertLocalDatabase(NEON, "pnpm db:migrate")).toThrow(
      /pnpm db:migrate against ep-x-pooler\.c-1\.us-east-1\.aws\.neon\.tech/,
    );
    expect(() => assertLocalDatabase(NEON, "x")).not.toThrow(/u:p/);
  });
});

describe("Unix sockets", () => {
  it("count as local", () => {
    expect(isLocalDatabase("postgres:///doozy?host=/var/run/postgresql")).toBe(true);
  });
});
