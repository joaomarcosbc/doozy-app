import { count } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAuth } from "@/server/auth/auth";
import { sessions, users } from "@/server/db/schema";

import { setupTestDb } from "../helpers/db";

// Preview deployments: GitHub only knows the production callback, so the OAuth round trip goes
// preview → GitHub → production → back to the preview (oauth-proxy). The preview must still refuse
// other accounts.
const prodDb = setupTestDb();
const previewDb = setupTestDb();
const PROD = "https://doozy.example.com";
const PREVIEW = "https://doozy-app-git-x-team.vercel.app";
const PROXY_SECRET = "proxy-secret-proxy-secret-proxy-012345";
const github = { clientId: "test-client", clientSecret: "test-secret" };

const prodAuth = () =>
  createAuth({
    db: prodDb.db,
    baseURL: PROD,
    productionURL: PROD,
    currentURL: PROD,
    proxySecret: PROXY_SECRET,
    secret: "prod-secret-prod-secret-prod-secret-0123",
    github,
    allowed: { login: "joaomarcosbc" },
  });
const previewAuth = () =>
  createAuth({
    db: previewDb.db,
    baseURL: PREVIEW,
    productionURL: PROD,
    currentURL: PREVIEW,
    proxySecret: PROXY_SECRET,
    secret: "preview-secret-preview-secret-preview-01",
    github,
    allowed: { login: "joaomarcosbc" },
  });

function fakeGithub(login: string, id: number) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.startsWith("https://github.com/login/oauth/access_token")) {
      return json({
        access_token: "gho_fake",
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    }
    if (url === "https://api.github.com/user") {
      return json({ id, login, name: login, email: `${login}@example.com`, avatar_url: "" });
    }
    if (url === "https://api.github.com/user/emails") {
      return json([{ email: `${login}@example.com`, primary: true, verified: true }]);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

const cookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

async function previewSignIn(login: string, id: number) {
  const preview = previewAuth();
  const start = await preview.handler(
    new Request(`${PREVIEW}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: PREVIEW },
      body: JSON.stringify({ provider: "github", callbackURL: "/today" }),
    }),
  );
  const authorize = new URL(((await start.json()) as { url: string }).url);
  // GitHub is sent back to production, never to the preview URL.
  expect(new URL(authorize.searchParams.get("redirect_uri")!).origin).toBe(PROD);

  fakeGithub(login, id);
  const prodCallback = await prodAuth().handler(
    new Request(
      `${PROD}/api/auth/callback/github?code=c&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`,
    ),
  );
  expect(prodCallback.status).toBe(302);
  const forward = new URL(prodCallback.headers.get("location")!, PROD);
  expect(forward.origin).toBe(PREVIEW);

  const final = await preview.handler(
    new Request(forward.href, { headers: { cookie: cookies(start) } }),
  );
  return final;
}

async function counts(db: typeof prodDb) {
  const [[u], [s]] = await Promise.all([
    db.db.select({ n: count() }).from(users),
    db.db.select({ n: count() }).from(sessions),
  ]);
  return { users: u.n, sessions: s.n };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Sign-in as the Server Action runs it: no request, only headers. */
async function serverActionSignIn(auth: ReturnType<typeof prodAuth>) {
  // On Vercel, VERCEL_URL is the deployment URL, never the custom domain.
  vi.stubEnv("VERCEL_URL", "doozy-app-abc123-team.vercel.app");
  const { url } = await auth.api.signInSocial({
    body: { provider: "github", callbackURL: "/today" },
    headers: new Headers(),
  });
  return new URL(url!);
}

describe("preview sign-in through the production callback", () => {
  it("leaves sign-in on production itself unproxied", async () => {
    const start = await prodAuth().handler(
      new Request(`${PROD}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: PROD },
        body: JSON.stringify({ provider: "github", callbackURL: "/today" }),
      }),
    );
    const authorize = new URL(((await start.json()) as { url: string }).url);
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${PROD}/api/auth/callback/github`);
  });

  it("keeps a production Server Action sign-in on production", async () => {
    const authorize = await serverActionSignIn(prodAuth());
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${PROD}/api/auth/callback/github`);
  });

  it("sends a preview Server Action sign-in back to the preview's own URL", async () => {
    const authorize = await serverActionSignIn(previewAuth());
    expect(new URL(authorize.searchParams.get("redirect_uri")!).origin).toBe(PROD);
    // The proxied callback URL travels inside the encrypted state; finish the flow to see it.
    fakeGithub("joaomarcosbc", 1001);
    const prodCallback = await prodAuth().handler(
      new Request(
        `${PROD}/api/auth/callback/github?code=c&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`,
      ),
    );
    expect(new URL(prodCallback.headers.get("location")!, PROD).origin).toBe(PREVIEW);
  });

  it("doesn't complete proxied sign-ins on production (forged profiles)", async () => {
    const prod = prodAuth();
    for (const path of [
      "/callback/github/oauth-proxy",
      "/callback/GitHub/oauth-proxy",
      "/callback/other/oauth-proxy",
      "/callback/github/OAuth-Prox%79/",
      "/oauth-proxy-callback",
    ]) {
      const res = await prod.handler(
        new Request(`${PROD}/api/auth${path}?callbackURL=%2F&profile=forged`),
      );
      expect(res.status).toBe(404);
    }
    expect(await counts(prodDb)).toEqual({ users: 0, sessions: 0 });
  });

  it("refuses another account on the preview, with nothing written anywhere", async () => {
    const res = await previewSignIn("intruder", 2002);
    const location = new URL(res.headers.get("location")!, PREVIEW);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("error")).toBe("access_restricted");
    expect(await counts(previewDb)).toEqual({ users: 0, sessions: 0 });
    expect(await counts(prodDb)).toEqual({ users: 0, sessions: 0 });
  });

  it("signs João in on the preview; production keeps no session", async () => {
    const res = await previewSignIn("joaomarcosbc", 1001);
    expect(new URL(res.headers.get("location")!, PREVIEW).pathname).toBe("/today");
    expect(await counts(previewDb)).toEqual({ users: 1, sessions: 1 });
    expect((await counts(prodDb)).sessions).toBe(0);
  });
});
