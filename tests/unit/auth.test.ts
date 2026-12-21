import { afterEach, describe, expect, it, vi } from "vitest";

import { actorLabel, userActor } from "@/server/auth/actor";
import {
  allowedGithub,
  isAllowedGithubIdentity,
  isAllowedGithubLogin,
} from "@/server/auth/allowlist";

afterEach(() => vi.unstubAllEnvs());

describe("allowlist", () => {
  it("defaults to joaomarcosbc and reads ALLOWED_GITHUB_LOGIN / ALLOWED_GITHUB_ID", () => {
    vi.stubEnv("ALLOWED_GITHUB_LOGIN", "");
    vi.stubEnv("ALLOWED_GITHUB_ID", "");
    expect(allowedGithub()).toEqual({ login: "joaomarcosbc" });
    vi.stubEnv("ALLOWED_GITHUB_LOGIN", " someone ");
    vi.stubEnv("ALLOWED_GITHUB_ID", "42");
    expect(allowedGithub()).toEqual({ login: "someone", id: "42" });
  });

  it("checks the id only when it is pinned", () => {
    expect(isAllowedGithubIdentity({ login: "a", id: 1 }, { login: "a" })).toBe(true);
    expect(isAllowedGithubIdentity({ login: "a", id: 1 }, { login: "a", id: "1" })).toBe(true);
    expect(isAllowedGithubIdentity({ login: "a", id: 2 }, { login: "a", id: "1" })).toBe(false);
    expect(isAllowedGithubIdentity({ login: "b", id: 1 }, { login: "a", id: "1" })).toBe(false);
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
    expect(
      actorLabel({ type: "agent", id: "t1", name: "Claude Code — notebook", scope: "read" }),
    ).toBe("agent:Claude Code — notebook");
  });
});
