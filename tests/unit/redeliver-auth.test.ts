import { describe, expect, it } from "vitest";

import { isCronAuthorized } from "@/server/github/redeliver";

describe("isCronAuthorized", () => {
  const secret = "s".repeat(32);
  it("accepts only Bearer with the exact secret", () => {
    expect(isCronAuthorized(`Bearer ${secret}`, secret)).toBe(true);
    for (const header of [
      null,
      "",
      secret,
      `Bearer ${secret}x`,
      `Bearer ${"t".repeat(32)}`,
      `Basic ${secret}`,
    ]) {
      expect(isCronAuthorized(header, secret)).toBe(false);
    }
  });
});
