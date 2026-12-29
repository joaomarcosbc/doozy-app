import { generateKeyPairSync } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createGitHubAppClient } from "@/server/github/client";

// T3.7: the real client's write token is scoped to the chosen repo and the PR's permissions. A
// stubbed fetch stands in for GitHub; the key is generated here, for this test only.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const INPUT = {
  files: [{ path: "AGENTS.md", content: "x" }],
  initialFile: { path: "README.md", content: "x" },
  blockers: ["AGENTS.md"],
  initialMessage: "m",
  commitMessage: "m",
  title: "t",
  body: "b",
  marker: "b",
};

type Seen = { url: string; method: string; body: unknown; auth: string | null };

function stubGitHub(
  tokenStatus: number,
  tokenError = "The permissions requested are not granted to this installation.",
) {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init.headers);
    seen.push({
      url,
      method: init.method ?? "GET",
      body: init.body ? JSON.parse(String(init.body)) : null,
      auth: headers.get("authorization"),
    });
    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/app/installations/7/access_tokens")) {
      return tokenStatus === 201
        ? json(201, {
            token: "ghs_scopedtoken",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            permissions: { contents: "write", pull_requests: "write", metadata: "read" },
            repository_selection: "selected",
          })
        : json(tokenStatus, { message: tokenError });
    }
    return json(500, { message: "stop here" });
  });
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

describe("GitHubAppClient.openBrainPullRequest", () => {
  it("asks for a token on the chosen repo only, with Contents and Pull requests write", async () => {
    const seen = stubGitHub(201);
    const client = createGitHubAppClient({ appId: 1, privateKey });
    await expect(client.openBrainPullRequest(7, "acme/horta-brain", INPUT)).rejects.toMatchObject({
      status: 500,
    });
    const tokenCall = seen.find((s) => s.url.endsWith("/access_tokens"))!;
    expect(tokenCall.method).toBe("POST");
    expect(tokenCall.body).toEqual({
      repositories: ["horta-brain"],
      permissions: { metadata: "read", contents: "write", pull_requests: "write" },
    });
    const repoCall = seen.find((s) => s.url.endsWith("/repos/acme/horta-brain"))!;
    expect(repoCall.auth).toMatch(/ghs_scopedtoken$/);
  });

  it("answers no_permission when the installation lacks the write permissions", async () => {
    const seen = stubGitHub(422);
    const client = createGitHubAppClient({ appId: 1, privateKey });
    expect(await client.openBrainPullRequest(7, "acme/horta-brain", INPUT)).toEqual({
      status: "no_permission",
    });
    expect(seen.some((s) => s.url.includes("/repos/"))).toBe(false);
  });

  it("tells a repo that left the installation from a missing permission", async () => {
    stubGitHub(
      422,
      "There is at least one repository that does not exist or is not accessible to the parent installation.",
    );
    const client = createGitHubAppClient({ appId: 1, privateKey });
    expect(await client.openBrainPullRequest(7, "acme/horta-brain", INPUT)).toEqual({
      status: "no_access",
    });
  });
});
