import { afterEach, describe, expect, it, vi } from "vitest";

import { actorLabel, userActor } from "@/server/auth/actor";
import { allowedGithubLogin, isAllowedGithubLogin } from "@/server/auth/allowlist";

afterEach(() => vi.unstubAllEnvs());

describe("allowlist", () => {
  it("defaults to joaomarcosbc and reads ALLOWED_GITHUB_LOGIN", () => {
    vi.stubEnv("ALLOWED_GITHUB_LOGIN", "");
    expect(allowedGithubLogin()).toBe("joaomarcosbc");
    vi.stubEnv("ALLOWED_GITHUB_LOGIN", " someone ");
    expect(allowedGithubLogin()).toBe("someone");
  });

  it("compares case-insensitively and rejects empty or non-string logins", () => {
    expect(isAllowedGithubLogin("JoaoMarcosBC", "joaomarcosbc")).toBe(true);
    expect(isAllowedGithubLogin("joaomarcosbc-fake", "joaomarcosbc")).toBe(false);
    expect(isAllowedGithubLogin("", "joaomarcosbc")).toBe(false);
    expect(isAllowedGithubLogin(undefined, "joaomarcosbc")).toBe(false);
    expect(isAllowedGithubLogin(42, "joaomarcosbc")).toBe(false);
  });
});

describe("actor", () => {
  it("labels actors as in the PRD history", () => {
    expect(actorLabel(userActor({ id: "u1", name: "João" }))).toBe("user");
    expect(actorLabel({ type: "agent", id: "t1", name: "Claude Code — notebook" })).toBe(
      "agent:Claude Code — notebook",
    );
  });
});
