import { describe, expect, it } from "vitest";

import { describeActivity } from "@/lib/activity";
import { zonedMidnight } from "@/lib/dates";
import { deployTone, groupCommitsByDay } from "@/lib/github";
import { isMissingPermission } from "@/server/github/client";
import { commitWindowStart } from "@/server/services/repo-activity";

describe("the commit window", () => {
  it("is today plus the 6 days before it, from midnight in São Paulo", () => {
    // 22/12/2026 01:00 in São Paulo is still the 22nd there, the 22nd 04:00 UTC.
    expect(commitWindowStart(new Date("2026-12-22T04:00:00Z")).toISOString()).toBe(
      "2026-12-16T03:00:00.000Z",
    );
    // 21/12 23:00 in São Paulo (already the 22nd in UTC) counts from the 15th.
    expect(commitWindowStart(new Date("2026-12-22T02:00:00Z")).toISOString()).toBe(
      "2026-12-15T03:00:00.000Z",
    );
  });

  it("follows the zone's offset of that day", () => {
    expect(zonedMidnight("2018-01-10").toISOString()).toBe("2018-01-10T02:00:00.000Z"); // old DST
    expect(zonedMidnight("2026-06-01", "UTC").toISOString()).toBe("2026-06-01T00:00:00.000Z");
  });
});

describe("isMissingPermission", () => {
  const forbidden = (message: string, headers: Record<string, string> = {}) =>
    Object.assign(new Error(message), { status: 403, response: { headers } });

  it("is a 403 for a permission, not a rate limit", () => {
    expect(isMissingPermission(forbidden("Resource not accessible by integration"))).toBe(true);
    expect(isMissingPermission(forbidden("Forbidden", { "x-ratelimit-remaining": "0" }))).toBe(
      false,
    );
    expect(isMissingPermission(forbidden("Forbidden", { "retry-after": "60" }))).toBe(false);
    expect(isMissingPermission(forbidden("You have exceeded a secondary rate limit"))).toBe(false);
    expect(isMissingPermission(Object.assign(new Error("Not Found"), { status: 404 }))).toBe(false);
  });
});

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
