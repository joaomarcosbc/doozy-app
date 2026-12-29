import { afterEach, describe, expect, it, vi } from "vitest";

import { POST } from "@/app/api/brain-health/route";

// The daily schedule's route (T3.2): only the scheduler, with CRON_SECRET, may run it.

afterEach(() => vi.unstubAllEnvs());

const call = (authorization?: string) =>
  POST(
    new Request("http://localhost/api/brain-health", {
      method: "POST",
      headers: authorization ? { authorization } : {},
    }),
  );

describe("POST /api/brain-health", () => {
  it("answers 503 until CRON_SECRET is set", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await call("Bearer x")).status).toBe(503);
  });

  it("refuses a missing or wrong secret", async () => {
    vi.stubEnv("CRON_SECRET", "s".repeat(32));
    expect((await call()).status).toBe(401);
    expect((await call(`Bearer ${"t".repeat(32)}`)).status).toBe(401);
  });
});
