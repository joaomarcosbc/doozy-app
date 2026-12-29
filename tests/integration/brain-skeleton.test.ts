import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity } from "@/server/db/schema";
import type { BrainPullRequestInput, BrainPullRequestResult } from "@/server/github/brain-pr";
import { openBrainPullRequest } from "@/server/github/brain-pr";
import { createBrain } from "@/server/github/brain-skeleton";
import type { GitHubAppClient } from "@/server/github/client";
import {
  BRAIN_CREATED,
  lastBrainCreation,
  listBrainSkeletonRepos,
} from "@/server/services/brain-skeleton";
import { DomainError } from "@/server/services/errors";
import { syncGitHubInstallations, type InstallationSnapshot } from "@/server/services/github";
import { importPlan } from "@/server/services/plan-import";
import { updateProjectLink } from "@/server/services/project-link";
import { archiveProject, createProject, getProject } from "@/server/services/projects";

import { FakeGitHubRepo } from "../helpers/fake-github-repo";
import { setupTestDb } from "../helpers/db";

// T3.7 "Criar brain": the service and its GitHub step, with a stub client (no real GitHub).

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const WRITER: Actor = { type: "agent", id: "t-w", name: "agente", scope: "write" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });
const NOW = new Date("2026-12-29T02:00:00Z"); // 28/12 in São Paulo

async function install(repos: string[]) {
  const snapshot: InstallationSnapshot = {
    installationId: 7,
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "selected",
    suspendedAt: null,
    repos: repos.map((fullName, i) => ({
      id: 700 + i,
      fullName,
      private: true,
      defaultBranch: "main",
    })),
  };
  await syncGitHubInstallations(svc({ type: "system", id: "system", name: "Doozy" }), [snapshot]);
}

let keys = 0;
async function project(extra: { appRepo?: string } = {}) {
  const key = `BS${String.fromCharCode(65 + Math.floor(keys / 26))}${String.fromCharCode(65 + (keys++ % 26))}`;
  const p = await createProject(svc(), { key, name: `Horta ${key}` });
  if (extra.appRepo) {
    await updateProjectLink(svc(), p.key, {
      appRepo: extra.appRepo,
      brainSource: null,
      brainRepo: null,
      planPath: null,
      questionsPath: null,
      decisionsPath: null,
      brainLocalPath: null,
      automationEnabled: true,
    });
  }
  return p;
}

/** A client that answers `result` and keeps what it was asked. */
function stub(result: BrainPullRequestResult) {
  const calls: Array<{ installationId: number; fullName: string; input: BrainPullRequestInput }> =
    [];
  const client: Pick<GitHubAppClient, "openBrainPullRequest"> = {
    async openBrainPullRequest(installationId, fullName, input) {
      calls.push({ installationId, fullName, input });
      return result;
    },
  };
  return { client, calls };
}

const OPENED: BrainPullRequestResult = {
  status: "opened",
  number: 3,
  url: "https://github.com/acme/horta-brain/pull/3",
  baseBranch: "main",
};

async function failure(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a domain error");
}

describe("createBrain", () => {
  it("opens the PR on an empty repo and links the project to the new brain", async () => {
    await install(["Acme/Horta-Brain"]);
    const p = await project();
    const gh = new FakeGitHubRepo({ owner: "Acme", name: "Horta-Brain" });
    const client: Pick<GitHubAppClient, "openBrainPullRequest"> = {
      openBrainPullRequest: (_id, fullName, input) =>
        openBrainPullRequest(gh.request, fullName, input),
    };

    const result = await createBrain(svc(), p.key, { repo: "acme/horta-brain" }, client, NOW);

    expect(result.status).toBe("opened");
    expect(result.pullRequest).toEqual({
      number: 1,
      url: "https://github.com/Acme/Horta-Brain/pull/1",
    });
    const branch = gh.filesAt("doozy/brain-skeleton");
    expect([...branch.keys()].sort()).toEqual([
      "AGENTS.md",
      "README.md",
      "arquitetura/adr/0001-brain-repo.md",
      "decisoes.md",
      "dominio/glossario.md",
      "operacao/perguntas-em-aberto.md",
      "produto/Plano-Implementacao.md",
    ]);
    expect(branch.get("README.md")).toContain(`# Horta ${p.key} — Brain`);
    expect(branch.get("decisoes.md")).toContain("| 28/12/2026 |");
    expect(gh.pulls[0].title).toBe(`Esqueleto do brain — Horta ${p.key}`);

    const linked = await getProject(svc(), p.key);
    expect(linked).toMatchObject({
      brainSource: "github",
      brainRepo: "Acme/Horta-Brain", // GitHub's spelling
      planPath: "produto/Plano-Implementacao.md",
      questionsPath: "operacao/perguntas-em-aberto.md",
      decisionsPath: "decisoes.md",
      version: p.version + 1,
    });
    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.projectId, p.id), eq(activity.action, BRAIN_CREATED)));
    expect(entry).toMatchObject({ actorType: "user", actorName: "João" });
    expect(entry.diff).toMatchObject({
      repo: "Acme/Horta-Brain",
      pull_request: { number: 1, url: "https://github.com/Acme/Horta-Brain/pull/1" },
      brainRepo: { from: null, to: "Acme/Horta-Brain" },
    });
    expect(await lastBrainCreation(svc(), p.id)).toMatchObject({
      repo: "Acme/Horta-Brain",
      number: 1,
    });

    // Once merged, the skeleton imports cleanly: one card, no questions, ADR-0001's decision.
    const imported = await importPlan(svc(), p.key, {
      markdown: branch.get("produto/Plano-Implementacao.md")!,
      source: "upload",
      questions: { markdown: branch.get("operacao/perguntas-em-aberto.md")!, path: "q.md" },
      decisions: { markdown: branch.get("decisoes.md")!, path: "decisoes.md" },
    });
    expect(imported).toMatchObject({
      created: 1,
      warnings: [],
      questionCount: 0,
      decisionCount: 1,
    });
  });

  it("is idempotent: a second click with the PR open links nothing new", async () => {
    await install(["acme/brain-race"]);
    const p = await project();
    const gh = new FakeGitHubRepo({ name: "brain-race" });
    // Two clicks racing: both pass the pre-check and reach GitHub before either links.
    let arrived = 0;
    let release!: () => void;
    const bothThere = new Promise<void>((resolve) => (release = resolve));
    const client: Pick<GitHubAppClient, "openBrainPullRequest"> = {
      async openBrainPullRequest(_id, fullName, input) {
        if (++arrived === 2) release();
        await bothThere;
        return openBrainPullRequest(gh.request, fullName, input);
      },
    };
    const [a, b] = await Promise.all([
      createBrain(svc(), p.key, { repo: "acme/brain-race" }, client, NOW),
      createBrain(svc(), p.key, { repo: "acme/brain-race" }, client, NOW),
    ]);
    expect([a.status, b.status].sort()).toEqual(["existing", "opened"]);
    expect(gh.pulls).toHaveLength(1);
    const entries = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.projectId, p.id), eq(activity.action, BRAIN_CREATED)));
    expect(entries).toHaveLength(1);
  });

  it("refuses before calling GitHub: linked brain, archived, unknown repo, app repo, agent", async () => {
    await install(["acme/brain-refuse", "acme/brain-free", "acme/refuse-app"]);
    const { client, calls } = stub(OPENED);

    const linked = await project();
    await createBrain(svc(), linked.key, { repo: "acme/brain-refuse" }, client, NOW);
    calls.length = 0;
    const again = await failure(
      createBrain(svc(), linked.key, { repo: "acme/brain-refuse" }, client, NOW),
    );
    expect(again.details.reason).toBe("brain_linked");

    const archived = await project();
    await archiveProject(svc(), archived.key);
    expect(
      (await failure(createBrain(svc(), archived.key, { repo: "acme/brain-free" }, client))).details
        .reason,
    ).toBe("project_archived");

    const p = await project({ appRepo: "acme/refuse-app" });
    expect(
      (await failure(createBrain(svc(), p.key, { repo: "acme/other" }, client))).details.reason,
    ).toBe("no_access");
    expect(
      (await failure(createBrain(svc(), p.key, { repo: "Acme/Refuse-App" }, client))).details
        .reason,
    ).toBe("app_repo");
    expect((await failure(createBrain(svc(), p.key, { repo: "not a repo" }, client))).code).toBe(
      "validation_failed",
    );
    expect(
      (await failure(createBrain(svc(WRITER), p.key, { repo: "acme/brain-free" }, client))).code,
    ).toBe("forbidden");
    expect(
      (await failure(createBrain(svc(), p.key, { repo: "acme/brain-free" }, null))).details.reason,
    ).toBe("github_not_configured");

    expect(calls).toEqual([]);
  });

  it("never offers nor takes a repo another project uses as app or brain repo", async () => {
    await install(["acme/used-brain", "acme/used-app", "acme/spare"]);
    const { client, calls } = stub(OPENED);
    const owner = await project({ appRepo: "acme/used-app" });
    await createBrain(svc(), owner.key, { repo: "acme/used-brain" }, client, NOW);
    calls.length = 0;

    expect(await listBrainSkeletonRepos(svc())).toEqual(["acme/spare"]);
    const p = await project();
    for (const repo of ["ACME/used-brain", "acme/Used-App"]) {
      expect((await failure(createBrain(svc(), p.key, { repo }, client, NOW))).details.reason).toBe(
        "repo_in_use",
      );
    }
    expect(calls).toEqual([]);
    expect((await getProject(svc(), p.key)).brainSource).toBeNull();
  });

  it("refuses a code repo on GitHub and links nothing", async () => {
    await install(["acme/client-app"]);
    const p = await project();
    const gh = new FakeGitHubRepo({
      name: "client-app",
      files: { "README.md": "# app", "CLAUDE.md": "regras", "src/main.go": "package main" },
    });
    const client: Pick<GitHubAppClient, "openBrainPullRequest"> = {
      openBrainPullRequest: (_id, fullName, input) =>
        openBrainPullRequest(gh.request, fullName, input),
    };
    const refused = await failure(
      createBrain(svc(), p.key, { repo: "acme/client-app" }, client, NOW),
    );
    expect(refused.details).toMatchObject({
      reason: "not_empty",
      found: ["CLAUDE.md", "src/main.go"],
    });
    expect(gh.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
    expect(gh.filesAt("main").get("README.md")).toBe("# app");
    expect((await getProject(svc(), p.key)).brainSource).toBeNull();
  });

  it("links nothing when GitHub refuses", async () => {
    await install(["acme/brain-denied"]);
    const p = await project();
    const refusals: Array<[BrainPullRequestResult, Record<string, unknown>]> = [
      [{ status: "no_permission" }, { reason: "no_write_permission" }],
      [{ status: "no_access" }, { reason: "no_access" }],
      [
        { status: "has_brain", found: ["AGENTS.md"] },
        { reason: "has_brain", found: ["AGENTS.md"] },
      ],
      [
        { status: "not_empty", found: ["go.mod"] },
        { reason: "not_empty", found: ["go.mod"] },
      ],
      [{ status: "foreign_branch" }, { reason: "foreign_branch" }],
    ];
    for (const [result, details] of refusals) {
      const error = await failure(
        createBrain(svc(), p.key, { repo: "acme/brain-denied" }, stub(result).client),
      );
      expect(error.details).toMatchObject(details);
    }

    const after = await getProject(svc(), p.key);
    expect(after).toMatchObject({ brainSource: null, brainRepo: null, version: p.version });
    expect(await lastBrainCreation(svc(), p.id)).toBeNull();
  });

  it("refuses a PR URL that isn't GitHub's", async () => {
    await install(["acme/brain-url"]);
    const p = await project();
    const { client } = stub({ ...OPENED, url: "javascript:alert(1)" });
    await expect(
      createBrain(svc(), p.key, { repo: "acme/brain-url" }, client, NOW),
    ).rejects.toThrow(/Unexpected pull request URL/);
    expect((await getProject(svc(), p.key)).brainSource).toBeNull();
  });

  it("sends the installation, the skeleton, the blockers and the key marker to GitHub", async () => {
    await install(["acme/brain-sends"]);
    const p = await project();
    const { client, calls } = stub(OPENED);
    await createBrain(svc(), p.key, { repo: "acme/brain-sends" }, client, NOW);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ installationId: 7, fullName: "acme/brain-sends" });
    expect(calls[0].input.blockers).toContain("AGENTS.md");
    expect(calls[0].input.initialFile.path).toBe("README.md");
    expect(calls[0].input.commitMessage).toBe(`Esqueleto do brain (${p.key})`);
    expect(calls[0].input.marker).toBe(`\`${p.key}\` no Doozy`);
    expect(calls[0].input.body).toContain(calls[0].input.marker);
    expect(calls[0].input.body).toContain("produto/Plano-Implementacao.md");
  });
});
