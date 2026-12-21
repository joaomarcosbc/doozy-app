import { createHash, randomBytes } from "node:crypto";

/**
 * Agent token format (PRD 5.4): `dz_` + 32 random bytes in base62. Only the SHA-256 of the whole
 * value is stored, with its last 4 characters so João can tell tokens apart.
 */
export const AGENT_TOKEN_PREFIX = "dz_";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** 62^43 > 2^256, so 32 bytes always fit in 43 base62 digits (left-padded). */
const BODY_LENGTH = 43;

export const AGENT_TOKEN_PATTERN = new RegExp(`^${AGENT_TOKEN_PREFIX}[0-9A-Za-z]{${BODY_LENGTH}}$`);

export function encodeBase62(bytes: Uint8Array, length = BODY_LENGTH): string {
  // tsconfig targets ES2017, so no bigint literals.
  const zero = BigInt(0);
  const radix = BigInt(62);
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let out = "";
  while (n > zero) {
    out = BASE62[Number(n % radix)] + out;
    n /= radix;
  }
  return out.padStart(length, "0");
}

export type GeneratedAgentToken = { value: string; hash: string; last4: string };

export function generateAgentToken(): GeneratedAgentToken {
  const value = AGENT_TOKEN_PREFIX + encodeBase62(randomBytes(32));
  return { value, hash: hashAgentToken(value), last4: value.slice(-4) };
}

/** Hex SHA-256 of the full token value. A token is high-entropy, so no salt or KDF is needed. */
export function hashAgentToken(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function isAgentTokenFormat(value: string): boolean {
  return AGENT_TOKEN_PATTERN.test(value);
}

/**
 * The token in an `Authorization` header: `undefined` when the header is absent, the token when it
 * is `Bearer dz_…`, and `null` for anything else. A request that sends credentials we can't accept
 * is refused; it never falls back to the session cookie.
 */
export function bearerToken(header: string | null | undefined): string | null | undefined {
  if (header == null) return undefined;
  const match = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
  return match && isAgentTokenFormat(match[1]) ? match[1] : null;
}
