import { describe, expect, it } from "vitest";

import { describeActivity } from "@/lib/activity";
import { deployTone, groupCommitsByDay } from "@/lib/github";

describe("groupCommitsByDay", () => {
  // 22/12/2026 10:00 in São Paulo (UTC-3).
  const now = new Date("2026-12-22T13:00:00Z");
  const at = (iso: string) => ({ committedAt: new Date(iso) });

  it("groups by day in João's time zone, newest first", () => {
    const commits = [
      at("2026-12-22T12:00:00Z"), // 09:00 today
      at("2026-12-22T02:00:00Z"), // 23:00 yesterday in São Paulo
      at("2026-12-21T12:00:00Z"),
      at("2026-12-17T12:00:00Z"),
    ];
    expect(groupCommitsByDay(commits, now).map((d) => [d.day, d.label, d.commits.length])).toEqual([
      ["2026-12-22", "Hoje", 1],
      ["2026-12-21", "Ontem", 2],
      ["2026-12-17", "quinta-feira, 17 de dez.", 1],
    ]);
  });

  it("is empty without commits", () => {
    expect(groupCommitsByDay([], now)).toEqual([]);
  });
});

describe("deployTone", () => {
  it("maps deployment states to the CI's tones", () => {
    expect(
      ["success", "inactive", "failure", "error", "queued", "in_progress"].map(deployTone),
    ).toEqual(["success", "success", "failure", "failure", "pending", "pending"]);
  });
});

describe("project.repo_synced in the history", () => {
  it("says what the sync brought", () => {
    expect(
      describeActivity({
        action: "project.repo_synced",
        diff: { repo: "exemplo/app", commits: 1, pulls: 2, deployments: 1 },
      }).summary,
    ).toBe("sincronizou a atividade de exemplo/app: 1 commit, 2 PRs abertos");
  });
});
