import { count } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAuth } from "@/server/auth/auth";
import { accounts, sessions, users } from "@/server/db/schema";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const BASE = "http://localhost:3000";

type GithubUser = { id: number; login: string; name: string; email: string };
const JOAO: GithubUser = {
  id: 1001,
  login: "joaomarcosbc",
  name: "João",
  email: "joao@example.com",
};
const OTHER: GithubUser = { id: 2002, login: "intruder", name: "Intruder", email: "x@example.com" };

function makeAuth() {
  return createAuth({
    db: testDb.db,
    baseURL: BASE,
    secret: "test-secret-test-secret-test-secret-0123",
    github: { clientId: "test-client", clientSecret: "test-secret" },
    allowedLogin: "joaomarcosbc",
  });
}

/** Fakes GitHub's token and user endpoints for one sign-in. */
function fakeGithub(user: GithubUser) {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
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
      return json({ ...user, avatar_url: `https://avatars.example.com/${user.id}` });
    }
    if (url === "https://api.github.com/user/emails") {
      return json([{ email: user.email, primary: true, verified: true }]);
    }
    return realFetch(input, init);
  });
}

function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/** Runs the browser side of the OAuth dance against the real Better Auth handler. */
async function signInWithGithub(auth: ReturnType<typeof makeAuth>, user: GithubUser) {
  const start = await auth.handler(
    new Request(`${BASE}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ provider: "github", callbackURL: "/" }),
    }),
  );
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const authorize = new URL(url);
  expect(authorize.origin + authorize.pathname).toBe("https://github.com/login/oauth/authorize");
  const state = authorize.searchParams.get("state")!;

  fakeGithub(user);
  const callback = await auth.handler(
    new Request(
      `${BASE}/api/auth/callback/github?code=fake-code&state=${encodeURIComponent(state)}`,
      {
        headers: { cookie: cookieHeader(start) },
      },
    ),
  );
  return callback;
}

async function rows() {
  const [[u], [s], [a]] = await Promise.all([
    testDb.db.select({ n: count() }).from(users),
    testDb.db.select({ n: count() }).from(sessions),
    testDb.db.select({ n: count() }).from(accounts),
  ]);
  return { users: u.n, sessions: s.n, accounts: a.n };
}

afterEach(() => vi.unstubAllGlobals());

describe("GitHub sign-in allowlist", () => {
  it("refuses any other account without creating a user or a session", async () => {
    const res = await signInWithGithub(makeAuth(), OTHER);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!, BASE);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("error")).toBe("access_restricted");
    expect(
      res.headers
        .getSetCookie()
        .some((c) => c.includes("session_token=") && !c.includes("Max-Age=0")),
    ).toBe(false);
    expect(await rows()).toEqual({ users: 0, sessions: 0, accounts: 0 });
  });

  it("signs in the allowed account and the session resolves to João", async () => {
    const auth = makeAuth();
    const res = await signInWithGithub(auth, JOAO);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!, BASE).pathname).toBe("/");

    const session = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader(res) }),
    });
    expect(session?.user.name).toBe("João");
    expect(session?.user.githubLogin).toBe("joaomarcosbc");
    expect(await rows()).toEqual({ users: 1, sessions: 1, accounts: 1 });

    const [account] = await testDb.db.select().from(accounts);
    expect(account.accessToken).not.toBe("gho_fake"); // encrypted at rest
  });

  it("matches the login case-insensitively and signs in again on the same user", async () => {
    const res = await signInWithGithub(makeAuth(), { ...JOAO, login: "JoaoMarcosBC" });
    expect(new URL(res.headers.get("location")!, BASE).pathname).toBe("/");
    expect((await rows()).users).toBe(1);
  });

  it("doesn't let a signed-in user change their GitHub login", async () => {
    const auth = makeAuth();
    const res = await signInWithGithub(auth, JOAO);
    const update = await auth.handler(
      new Request(`${BASE}/api/auth/update-user`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE, cookie: cookieHeader(res) },
        body: JSON.stringify({ githubLogin: "intruder" }),
      }),
    );
    expect(update.status).toBe(404);
  });

  it("refuses an existing user once the allowlist no longer includes them", async () => {
    const auth = createAuth({
      db: testDb.db,
      baseURL: BASE,
      secret: "test-secret-test-secret-test-secret-0123",
      github: { clientId: "test-client", clientSecret: "test-secret" },
      allowedLogin: "someone-else",
    });
    const before = await rows();
    const res = await signInWithGithub(auth, JOAO);
    expect(new URL(res.headers.get("location")!, BASE).searchParams.get("error")).toBe(
      "access_restricted",
    );
    expect((await rows()).sessions).toBe(before.sessions);
  });
});
