import { createHash, randomInt } from "node:crypto";

import { withAppDb } from "./auth";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** An agent token, stored the way the app stores it (only the hash), removed after the test. */
export async function withToken(
  fn: (token: string) => Promise<void>,
  { name = "e2e-api", scope = "write" }: { name?: string; scope?: "read" | "write" } = {},
) {
  const value = `dz_${Array.from({ length: 43 }, () => BASE62[randomInt(62)]).join("")}`;
  const hash = createHash("sha256").update(value).digest("hex");
  await withAppDb((db) =>
    db.query("INSERT INTO agent_tokens (name, token_hash, last4, scope) VALUES ($1, $2, $3, $4)", [
      name,
      hash,
      value.slice(-4),
      scope,
    ]),
  );
  try {
    await fn(value);
  } finally {
    await withAppDb((db) => db.query("DELETE FROM agent_tokens WHERE token_hash = $1", [hash]));
  }
}
