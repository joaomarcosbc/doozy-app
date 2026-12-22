import { sign } from "@octokit/webhooks-methods";
import { eq } from "drizzle-orm";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { projects } from "@/server/db/schema";
import { handleGitHubWebhook } from "@/server/github/webhook";
import { createProject, getProject } from "@/server/services/projects";
import { getRepoActivity } from "@/server/services/repo-activity";

import { setupTestDb } from "../helpers/db";

// T2.9, acceptance: no GitHub API call per page render. Every way to reach GitHub throws here
// (the App's Octokit and Doozy's client), then the repo page renders from what webhooks stored.

const github = vi.hoisted(() => ({ calls: 0 }));

vi.mock("@octokit/app", () => ({
  App: class {
    constructor() {
      github.calls++;
      throw new Error("GitHub API called while rendering");
    }
  },
}));

vi.mock("@/server/github/client", () => {
  const fail = () => {
    github.calls++;
    throw new Error("GitHub API called while rendering");
  };
  return { createGitHubAppClient: fail, githubClientFromEnv: fail };
});

// The page's project loader reads the session; here it hands the test's database and project.
const page = vi.hoisted(() => ({ svc: null as unknown, project: null as unknown }));
vi.mock("@/app/(app)/projects/[key]/load", () => ({
  loadProject: async () => ({ svc: page.svc, project: page.project }),
}));
// Next's Link needs the app router mounted; a plain anchor renders the same href.
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...props }, children),
}));

const testDb = setupTestDb();
const SECRET = "test-webhook-secret";
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = () => ({ db: testDb.db, actor: JOAO });

async function deliver(event: string, id: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const res = await handleGitHubWebhook(
    new Request("http://localhost/api/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": id,
        "x-hub-signature-256": await sign(SECRET, body),
      },
      body,
    }),
    // The webhook route reads GitHub only for a brain's plan: no client needed here.
    { db: () => testDb.db, secret: () => SECRET, client: () => null },
  );
  expect(res.status).toBe(200);
}

/** Resolves the async server components of a tree (React's static renderer can't). */
async function resolve(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(resolve));
  if (!isValidElement(node)) return node;
  const element = node as ReactElement<{ children?: ReactNode }>;
  const type = element.type as unknown;
  if (typeof type === "function" && type.constructor.name === "AsyncFunction") {
    return resolve(await (type as (p: unknown) => Promise<ReactNode>)(element.props));
  }
  if (element.props.children === undefined) return element;
  return {
    ...element,
    props: { ...element.props, children: await resolve(element.props.children) },
  };
}

describe("the repo page", () => {
  it("renders from the database without calling GitHub", async () => {
    const project = await createProject(svc(), { key: "RENDR", name: "Render" });
    const repo = "exemplo/render-app";
    await testDb.db.update(projects).set({ appRepo: repo }).where(eq(projects.id, project.id));
    const repository = {
      full_name: repo,
      html_url: `https://github.com/${repo}`,
      default_branch: "main",
    };
    await deliver("push", "render-1", {
      ref: "refs/heads/main",
      after: "1".repeat(40),
      commits: [
        {
          id: "1".repeat(40),
          message: "Commit renderizado",
          url: `https://github.com/${repo}/commit/1`,
          timestamp: new Date().toISOString(),
          author: { name: "João", username: "joao" },
        },
      ],
      repository,
    });
    await deliver("pull_request", "render-2", {
      action: "opened",
      number: 4,
      pull_request: {
        number: 4,
        html_url: `https://github.com/${repo}/pull/4`,
        title: "PR renderizado",
        state: "open",
        merged: false,
        draft: false,
        updated_at: new Date().toISOString(),
        head: { ref: "feature", sha: "4".repeat(40) },
        base: { ref: "main" },
      },
      repository,
    });
    await deliver("deployment_status", "render-3", {
      deployment_status: {
        state: "success",
        environment_url: "https://render.example.app",
        created_at: new Date().toISOString(),
      },
      deployment: {
        id: 1,
        sha: "1".repeat(40),
        ref: "main",
        environment: "Production",
        created_at: new Date().toISOString(),
      },
      repository,
    });

    // The panel's data function.
    const data = await getRepoActivity(svc(), project.key);
    expect([data.commits.length, data.pulls.length, data.deployments.length]).toEqual([1, 1, 1]);

    // The page itself.
    page.svc = svc();
    page.project = await getProject(svc(), project.key);
    const { default: ProjectRepoPage } = await import("@/app/(app)/projects/[key]/repo/page");
    const tree = ProjectRepoPage({
      params: Promise.resolve({ key: project.key }),
      searchParams: Promise.resolve({}),
    } as Parameters<typeof ProjectRepoPage>[0]);
    const html = renderToStaticMarkup((await resolve(tree)) as ReactElement);
    expect(html).toContain("Commit renderizado");
    expect(html).toContain("PR renderizado");
    expect(html).toContain("Production");
    expect(github.calls).toBe(0);
  });
});
