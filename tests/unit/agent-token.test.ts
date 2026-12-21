import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createAgentTokenInput } from "@/lib/schemas/token";
import type { Actor } from "@/server/auth/actor";
import {
  AGENT_TOKEN_PATTERN,
  bearerToken,
  encodeBase62,
  generateAgentToken,
  hashAgentToken,
} from "@/server/auth/agent-token";
import { requireUserActor, requireWrite } from "@/server/services/access";
import { DomainError } from "@/server/services/errors";

const USER: Actor = { type: "user", id: "u1", name: "João" };
const READ: Actor = { type: "agent", id: "t1", name: "Leitor", scope: "read" };
const WRITE: Actor = { type: "agent", id: "t2", name: "Escritor", scope: "write" };
const SYSTEM: Actor = { type: "system", id: "system", name: "Doozy" };

function codeOf(fn: () => void): string | undefined {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return (error as DomainError).code;
  }
  return undefined;
}

describe("agent token format (PRD 5.4)", () => {
  it("is dz_ + 32 random bytes in base62, with its SHA-256 and last 4 characters", () => {
    const { value, hash, last4 } = generateAgentToken();
    expect(value).toMatch(AGENT_TOKEN_PATTERN);
    expect(value).toHaveLength(3 + 43);
    expect(hash).toBe(createHash("sha256").update(value).digest("hex"));
    expect(hash).not.toContain(value.slice(3));
    expect(last4).toBe(value.slice(-4));
  });

  it("never repeats", () => {
    const values = new Set(Array.from({ length: 200 }, () => generateAgentToken().value));
    expect(values.size).toBe(200);
  });

  it("encodes base62 with fixed width", () => {
    expect(encodeBase62(new Uint8Array(32))).toBe("0".repeat(43));
    expect(encodeBase62(new Uint8Array(32).fill(255))).toHaveLength(43);
    expect(encodeBase62(Uint8Array.from([61]), 2)).toBe("0z");
    expect(encodeBase62(Uint8Array.from([62]), 2)).toBe("10");
  });

  it("hashes deterministically", () => {
    expect(hashAgentToken("dz_abc")).toBe(hashAgentToken("dz_abc"));
    expect(hashAgentToken("dz_abc")).not.toBe(hashAgentToken("dz_abd"));
  });
});

describe("bearerToken", () => {
  const token = generateAgentToken().value;

  it("is undefined without an Authorization header", () => {
    expect(bearerToken(null)).toBeUndefined();
    expect(bearerToken(undefined)).toBeUndefined();
  });

  it("extracts a dz_ token, case-insensitively on the scheme", () => {
    expect(bearerToken(`Bearer ${token}`)).toBe(token);
    expect(bearerToken(`bearer  ${token} `)).toBe(token);
  });

  it("is null for any other credential, so the request is refused", () => {
    expect(bearerToken("")).toBeNull();
    expect(bearerToken("Bearer")).toBeNull();
    expect(bearerToken("Bearer gho_something")).toBeNull();
    expect(bearerToken(`Basic ${token}`)).toBeNull();
    expect(bearerToken(`Bearer ${token} extra`)).toBeNull();
    expect(bearerToken(`Bearer ${token}x`)).toBeNull();
  });
});

describe("scope checks", () => {
  it("requireWrite refuses read tokens only", () => {
    expect(codeOf(() => requireWrite({ actor: READ }))).toBe("forbidden");
    expect(codeOf(() => requireWrite({ actor: WRITE }))).toBeUndefined();
    expect(codeOf(() => requireWrite({ actor: USER }))).toBeUndefined();
    expect(codeOf(() => requireWrite({ actor: SYSTEM }))).toBeUndefined();
  });

  it("requireUserActor accepts João's session only", () => {
    expect(codeOf(() => requireUserActor({ actor: USER }))).toBeUndefined();
    expect(codeOf(() => requireUserActor({ actor: WRITE }))).toBe("forbidden");
    expect(codeOf(() => requireUserActor({ actor: READ }))).toBe("forbidden");
    expect(codeOf(() => requireUserActor({ actor: SYSTEM }))).toBe("forbidden");
  });
});

describe("createAgentTokenInput", () => {
  it("trims the name and requires a known scope", () => {
    expect(createAgentTokenInput.parse({ name: "  CI  ", scope: "write" })).toEqual({
      name: "CI",
      scope: "write",
    });
    expect(createAgentTokenInput.safeParse({ name: " ", scope: "read" }).success).toBe(false);
    expect(createAgentTokenInput.safeParse({ name: "x", scope: "admin" }).success).toBe(false);
    expect(createAgentTokenInput.safeParse({ name: "x".repeat(81), scope: "read" }).success).toBe(
      false,
    );
  });
});
