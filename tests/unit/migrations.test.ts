import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

// Drizzle's migrator applies a migration only if its journal timestamp is newer than the last
// applied one. A migration generated on an old branch and merged later would be skipped silently.
describe("drizzle/ migrations", () => {
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as Journal;

  it("have strictly increasing journal timestamps", () => {
    const whens = journal.entries.map((e) => e.when);
    for (let i = 1; i < whens.length; i++) expect(whens[i]).toBeGreaterThan(whens[i - 1]);
  });

  it("match the SQL files on disk, in order", () => {
    const files = readdirSync("drizzle")
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(journal.entries.map((e) => `${e.tag}.sql`)).toEqual(files);
    journal.entries.forEach((e, i) => expect(e.idx).toBe(i));
  });
});
