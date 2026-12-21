import { describe, expect, it } from "vitest";

import { contentSecurityPolicy, securityHeaders } from "@/lib/security-headers";
import { shouldMigrate } from "@/server/db/migrate-deploy";

describe("build-time migrations", () => {
  it("always migrate production", () => {
    expect(shouldMigrate({ VERCEL_ENV: "production" }).migrate).toBe(true);
  });
  it("migrate a preview only when it has its own database branch", () => {
    expect(shouldMigrate({ VERCEL_ENV: "preview" }).migrate).toBe(false);
    expect(shouldMigrate({ VERCEL_ENV: "preview", PREVIEW_DATABASE_BRANCHING: "1" }).migrate).toBe(
      true,
    );
  });
  it("skip outside Vercel", () => {
    expect(shouldMigrate({}).migrate).toBe(false);
  });
});

describe("security headers", () => {
  it("lock down framing, objects and form targets", () => {
    const csp = contentSecurityPolicy({ dev: false, vercelEnv: "production" });
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("form-action 'self' https://github.com");
    expect(csp).toContain("upgrade-insecure-requests");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("vercel.live");
  });
  it("allow eval only in dev and the Vercel toolbar only on previews", () => {
    expect(contentSecurityPolicy({ dev: true })).toContain("'unsafe-eval'");
    expect(contentSecurityPolicy({ dev: false, vercelEnv: "preview" })).toContain(
      "https://vercel.live",
    );
    expect(contentSecurityPolicy({ dev: false })).not.toContain("upgrade-insecure-requests");
    // Preview sign-in without JS redirects through production; form-action covers every hop.
    expect(
      contentSecurityPolicy({
        dev: false,
        vercelEnv: "preview",
        authProductionURL: "https://doozy.joaomarcos.dev/",
      }),
    ).toMatch(/form-action [^;]*https:\/\/doozy\.joaomarcos\.dev(;| )/);
    expect(
      contentSecurityPolicy({
        dev: false,
        vercelEnv: "production",
        authProductionURL: "https://doozy.joaomarcos.dev",
      }),
    ).toContain("form-action 'self' https://github.com;");
  });
  it("send HSTS only on Vercel (HTTPS)", () => {
    const keys = (env: { dev: boolean; vercelEnv?: string }) =>
      securityHeaders(env).map((h) => h.key);
    expect(keys({ dev: false, vercelEnv: "production" })).toContain("Strict-Transport-Security");
    expect(keys({ dev: false })).not.toContain("Strict-Transport-Security");
    const hsts = securityHeaders({ dev: false, vercelEnv: "production" }).find(
      (h) => h.key === "Strict-Transport-Security",
    );
    expect(hsts?.value).not.toContain("preload");
    expect(keys({ dev: false })).toEqual(
      expect.arrayContaining([
        "Content-Security-Policy",
        "X-Content-Type-Options",
        "Referrer-Policy",
      ]),
    );
  });
});

describe("auth URLs", async () => {
  // index.ts is server-only and imports next/headers; authUrls itself is pure.
  const { authUrls } = await import("@/server/auth");

  it("use BETTER_AUTH_URL in production and still enable the proxy for previews", () => {
    expect(
      authUrls({
        VERCEL_ENV: "production",
        BETTER_AUTH_URL: "https://doozy.joaomarcos.dev",
        AUTH_PRODUCTION_URL: "https://doozy.joaomarcos.dev",
      }),
    ).toEqual({
      baseURL: "https://doozy.joaomarcos.dev",
      productionURL: "https://doozy.joaomarcos.dev",
      currentURL: "https://doozy.joaomarcos.dev",
    });
  });

  it("trust only a preview's own branch and deployment hosts", () => {
    const urls = authUrls({
      VERCEL_ENV: "preview",
      VERCEL_BRANCH_URL: "doozy-app-git-x-team.vercel.app",
      VERCEL_URL: "doozy-app-abc123-team.vercel.app",
      AUTH_PRODUCTION_URL: "https://doozy.joaomarcos.dev",
      PREVIEW_DATABASE_BRANCHING: "1",
    });
    expect(urls.baseURL).toEqual({
      allowedHosts: ["doozy-app-git-x-team.vercel.app", "doozy-app-abc123-team.vercel.app"],
      protocol: "https",
    });
    expect(urls.productionURL).toBe("https://doozy.joaomarcos.dev");
    expect(urls.currentURL).toBe("https://doozy-app-git-x-team.vercel.app");
  });

  it("give a preview without its own database branch no sign-in", () => {
    const urls = authUrls({
      VERCEL_ENV: "preview",
      VERCEL_URL: "doozy-app-abc123-team.vercel.app",
      AUTH_PRODUCTION_URL: "https://doozy.joaomarcos.dev",
    });
    expect(urls.productionURL).toBeUndefined();
  });
});
