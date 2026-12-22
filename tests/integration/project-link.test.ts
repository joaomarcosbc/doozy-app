import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity } from "@/server/db/schema";
import { checkBrainFiles, saveProjectLink } from "@/server/github/brain-files";
import type { GitHubAppClient } from "@/server/github/client";
import { DomainError } from "@/server/services/errors";
import { syncGitHubInstallations, type InstallationSnapshot } from "@/server/services/github";
import { updateProjectLink, type ProjectLink } from "@/server/services/project-link";
import { createProject } from "@/server/services/projects";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-read", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });

const snapshot = (
  installationId: number,
  repos: string[],
  extra: Partial<InstallationSnapshot> = {},
): InstallationSnapshot => ({
  installationId,
  accountLogin: repos[0]?.split("/")[0] ?? "acme",
  accountType: "Organization",
  repositorySelection: "selected",
  suspendedAt: null,
  repos: repos.map((fullName, i) => ({
    id: installationId * 100 + i,
    fullName,
    private: true,
    defaultBranch: "main",
  })),
  ...extra,
});

async function install(...snapshots: InstallationSnapshot[]) {
  await syncGitHubInstallations(svc({ type: "system", id: "system", name: "Doozy" }), snapshots);
}

const LINK: ProjectLink = {
  appRepo: null,
  brainSource: null,
  brainRepo: null,
  planPath: null,
  questionsPath: null,
  decisionsPath: null,
  brainLocalPath: null,
  automationEnabled: true,
};

let keys = 0;
async function project() {
  const key = `PL${String.fromCharCode(65 + Math.floor(keys / 26))}${String.fromCharCode(65 + (keys++ % 26))}`;
  return createProject(svc(), { key, name: `Projeto ${key}` });
}

async function failure(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a domain error");
}

/** No app repo in these tests: the repo sync (T2.9) is never asked. */
const unexpected = async (): Promise<never> => {
  throw new Error("unexpected repo activity read");
};

/** A fake GitHub: the files that exist, per `repo:path`; anything else is missing. */
function files(
  existing: string[],
  calls: string[] = [],
): Pick<GitHubAppClient, "filesExist" | "readRepoActivity"> {
  return {
    async filesExist(installationId, fullName, paths) {
      return paths.map((path) => {
        calls.push(`${installationId}:${fullName}:${path}`);
        return existing.includes(`${fullName}:${path}`);
      });
    },
    readRepoActivity: unexpected,
  };
}

describe("updateProjectLink", () => {
  it("lets two projects share a brain with different plans", async () => {
    await install(snapshot(1, ["acme/clinic-brain", "acme/lab-app", "acme/vet-app"]));
    const lab = await project();
    const vet = await project();
    const shared = { ...LINK, brainSource: "github" as const, brainRepo: "acme/clinic-brain" };

    const a = await updateProjectLink(svc(), lab.key, {
      ...shared,
      appRepo: "acme/lab-app",
      planPath: "produto/lab/Plano.md",
      decisionsPath: "decisoes.md",
    });
    const b = await updateProjectLink(svc(), vet.key, {
      ...shared,
      appRepo: "acme/vet-app",
      planPath: "produto/vet/Plano.md",
      decisionsPath: "decisoes.md",
    });

    expect(a).toMatchObject({ brainRepo: "acme/clinic-brain", planPath: "produto/lab/Plano.md" });
    expect(b).toMatchObject({ brainRepo: "acme/clinic-brain", planPath: "produto/vet/Plano.md" });
  });

  it("stores the repo as GitHub spells it and records what changed", async () => {
    await install(snapshot(2, ["Acme/Brain"]));
    const p = await project();
    const after = await updateProjectLink(
      svc(),
      p.key,
      {
        ...LINK,
        brainSource: "github",
        brainRepo: "acme/brain",
        planPath: "produto/Plano-Implementacao.md",
        brainLocalPath: "~/dev/acme/brain",
        automationEnabled: false,
      },
      { expectedVersion: p.version },
    );
    expect(after).toMatchObject({ brainRepo: "Acme/Brain", version: p.version + 1 });

    const rows = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.entityId, p.id), eq(activity.action, "project.updated")));
    expect(rows).toHaveLength(1);
    expect(rows[0].diff).toEqual({
      brainSource: { from: null, to: "github" },
      brainRepo: { from: null, to: "Acme/Brain" },
      planPath: { from: null, to: "produto/Plano-Implementacao.md" },
      brainLocalPath: { from: null, to: "~/dev/acme/brain" },
      automationEnabled: { from: true, to: false },
    });

    // Saving the same link again changes nothing and records nothing.
    const again = await updateProjectLink(svc(), p.key, {
      ...LINK,
      brainSource: "github",
      brainRepo: "Acme/Brain",
      planPath: "produto/Plano-Implementacao.md",
      brainLocalPath: "~/dev/acme/brain",
      automationEnabled: false,
    });
    expect(again.version).toBe(after.version);
    const after2 = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.entityId, p.id), eq(activity.action, "project.updated")));
    expect(after2).toHaveLength(1);
  });

  it("refuses a repo the App can't read, but keeps one that's already saved", async () => {
    await install(snapshot(3, ["acme/kept-app"]));
    const p = await project();
    const linked = await updateProjectLink(svc(), p.key, { ...LINK, appRepo: "acme/kept-app" });

    const error = await failure(
      updateProjectLink(svc(), p.key, { ...LINK, appRepo: "someone/else" }),
    );
    expect(error.code).toBe("validation_failed");
    expect(error.details.issues).toEqual([
      { path: "appRepo", message: "A GitHub App não tem acesso a esse repositório" },
    ]);

    // The App loses access (the installation is gone); an unrelated edit still saves.
    await install();
    const edited = await updateProjectLink(svc(), p.key, {
      ...LINK,
      appRepo: "acme/kept-app",
      brainLocalPath: "~/dev/kept",
    });
    expect(edited).toMatchObject({ appRepo: "acme/kept-app", version: linked.version + 1 });
  });

  it("doesn't offer repos of a suspended installation", async () => {
    await install(snapshot(4, ["acme/paused"], { suspendedAt: new Date() }));
    const p = await project();
    const error = await failure(
      updateProjectLink(svc(), p.key, { ...LINK, appRepo: "acme/paused" }),
    );
    expect(error.code).toBe("validation_failed");
  });

  it("validates the shape of the link", async () => {
    const p = await project();
    const issues = async (input: ProjectLink) =>
      (await failure(updateProjectLink(svc(), p.key, input))).details.issues;

    expect(await issues({ ...LINK, brainSource: "github", planPath: "p.md" })).toEqual([
      { path: "brainRepo", message: "Escolha o repo do brain" },
    ]);
    expect(await issues({ ...LINK, brainSource: "upload" })).toEqual([
      { path: "planPath", message: "Informe o caminho do plano" },
    ]);
    expect(await issues({ ...LINK, brainRepo: "acme/brain" })).toEqual([
      { path: "brainRepo", message: "Repo do brain só vale com a fonte GitHub" },
    ]);
    for (const bad of ["/etc/passwd", "../outro/plano.md", "produto//plano.md", "a\\b.md"]) {
      const found = (await issues({ ...LINK, brainSource: "upload", planPath: bad })) as Array<{
        path: string;
      }>;
      expect(found.map((i) => i.path)).toEqual(["planPath"]);
    }
    expect(
      ((await issues({ ...LINK, appRepo: "not a repo" })) as Array<{ path: string }>)[0].path,
    ).toBe("appRepo");
    const source = (await issues({
      ...LINK,
      brainSource: "ftp" as never,
      planPath: "p.md",
    })) as Array<{ path: string }>;
    expect(source.map((i) => i.path)).toEqual(["brainSource"]);
  });

  it("saves an upload brain without any installation", async () => {
    await install();
    const p = await project();
    const after = await updateProjectLink(svc(), p.key, {
      ...LINK,
      brainSource: "upload",
      planPath: "produto/Plano.md",
    });
    expect(after).toMatchObject({ brainSource: "upload", brainRepo: null });
  });

  it("needs write scope, and the version must match", async () => {
    const p = await project();
    expect((await failure(updateProjectLink(svc(READER), p.key, LINK))).code).toBe("forbidden");
    const stale = await failure(
      updateProjectLink(svc(), p.key, { ...LINK, brainLocalPath: "~/x" }, { expectedVersion: 99 }),
    );
    expect(stale.code).toBe("version_conflict");
    expect((await failure(updateProjectLink(svc(), "NOPE", LINK))).code).toBe("not_found");
  });
});

describe("checkBrainFiles", () => {
  const github = {
    brainSource: "github" as const,
    brainRepo: "acme/check-brain",
    planPath: "produto/Plano.md",
    questionsPath: "operacao/perguntas.md",
    decisionsPath: "decisoes.md",
  };

  it("lists the paths missing on the default branch", async () => {
    await install(snapshot(5, ["acme/check-brain"]));
    const calls: string[] = [];
    const result = await checkBrainFiles(
      svc(),
      github,
      files(["acme/check-brain:produto/Plano.md"], calls),
    );
    expect(result).toEqual({ status: "checked", missing: ["questionsPath", "decisionsPath"] });
    expect(calls).toEqual([
      "5:acme/check-brain:produto/Plano.md",
      "5:acme/check-brain:operacao/perguntas.md",
      "5:acme/check-brain:decisoes.md",
    ]);
  });

  it("a missing path is a warning: the link saved anyway", async () => {
    await install(snapshot(6, ["acme/warn-brain"]));
    const p = await project();
    const link = { ...LINK, ...github, brainRepo: "acme/warn-brain", planPath: "nao/existe.md" };
    const { project: saved, check } = await saveProjectLink(
      svc(),
      p.key,
      link,
      {},
      files(["acme/warn-brain:decisoes.md"]),
    );
    expect(saved).toMatchObject({ planPath: "nao/existe.md", version: p.version + 1 });
    expect(check).toEqual({ status: "checked", missing: ["planPath", "questionsPath"] });

    // GitHub failing doesn't undo the save either.
    const down = {
      filesExist: async () => {
        throw new Error("GitHub down");
      },
      readRepoActivity: unexpected,
    };
    const error = console.error;
    console.error = () => {};
    try {
      const again = await saveProjectLink(
        svc(),
        p.key,
        { ...link, brainLocalPath: "~/b" },
        {},
        down,
      );
      expect(again.project.brainLocalPath).toBe("~/b");
      expect(again.check).toEqual({ status: "unavailable", reason: "error" });
    } finally {
      console.error = error;
    }
  });

  it("skips empty paths and non-GitHub brains", async () => {
    await install(snapshot(7, ["acme/check-brain"]));
    const calls: string[] = [];
    expect(
      await checkBrainFiles(
        svc(),
        { ...github, questionsPath: null, decisionsPath: null },
        files(["acme/check-brain:produto/Plano.md"], calls),
      ),
    ).toEqual({ status: "checked", missing: [] });
    expect(calls).toHaveLength(1);
    expect(await checkBrainFiles(svc(), { ...github, brainSource: "upload" }, files([]))).toEqual({
      status: "skipped",
    });
  });

  it("says when it couldn't look", async () => {
    await install(snapshot(8, ["acme/check-brain"]));
    expect(await checkBrainFiles(svc(), github, null)).toEqual({
      status: "unavailable",
      reason: "not_configured",
    });
    expect(await checkBrainFiles(svc(), { ...github, brainRepo: "acme/gone" }, files([]))).toEqual({
      status: "unavailable",
      reason: "no_access",
    });
    const broken = {
      filesExist: async () => {
        throw Object.assign(new Error("Bad credentials"), { status: 401 });
      },
    };
    const error = console.error;
    console.error = () => {};
    try {
      expect(await checkBrainFiles(svc(), github, broken)).toEqual({
        status: "unavailable",
        reason: "error",
      });
    } finally {
      console.error = error;
    }
  });
});
