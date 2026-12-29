import { describe, expect, it } from "vitest";

import { brainKeys, normalizeLocalPath, normalizePlanPath, planKeys } from "@/lib/brain-path";

// T3.8: two spellings of one brain folder or plan file must match, so a brain shared with a
// project without AI is recognized. Synthetic paths only.

describe("normalizeLocalPath", () => {
  it("treats ~ and a home folder as the same, resolves . and .., ignores case and slashes", () => {
    const same = [
      "~/dev/cliente/brain",
      "~/dev/cliente/brain/",
      "/Users/exemplo/dev/cliente/brain",
      "/home/exemplo/dev//cliente/./brain",
      "~/dev/outro/../cliente/Brain",
      "  ~\\dev\\cliente\\brain  ",
    ];
    for (const path of same) expect(normalizeLocalPath(path)).toBe("~/dev/cliente/brain");
  });

  it("keeps different folders apart", () => {
    expect(normalizeLocalPath("~/dev/cliente/brain")).not.toBe(
      normalizeLocalPath("~/dev/cliente/brain2"),
    );
    expect(normalizeLocalPath("/srv/brain")).toBe("/srv/brain");
    expect(normalizeLocalPath("/srv/brain")).not.toBe(normalizeLocalPath("~/srv/brain"));
  });
});

describe("plan and brain keys", () => {
  it("a plan path compares without ./, a leading slash or case", () => {
    for (const path of ["produto/Plano.md", "./produto/Plano.md", "/produto/plano.md"]) {
      expect(normalizePlanPath(path)).toBe("produto/plano.md");
    }
  });

  it("names a brain by its repo and its folder; a plan by each of them", () => {
    const p = {
      brainRepo: "Exemplo/Brain",
      brainLocalPath: "/home/x/dev/brain/",
      planPath: "./produto/Plano.md",
    };
    expect(brainKeys(p)).toEqual(["repo:exemplo/brain", "path:~/dev/brain"]);
    expect(planKeys(p)).toEqual([
      "repo:exemplo/brain#produto/plano.md",
      "path:~/dev/brain#produto/plano.md",
    ]);
    expect(brainKeys({ brainRepo: null, brainLocalPath: " ", planPath: null })).toEqual([]);
    expect(planKeys({ ...p, planPath: null })).toEqual([]);
  });
});
