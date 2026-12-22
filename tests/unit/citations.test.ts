import { describe, expect, it } from "vitest";

import { findCitations } from "@/server/github/citations";

describe("findCitations (PRD 5.12)", () => {
  it("finds KEY-N in any case, once each", () => {
    expect(findCitations("Fix SCA-42 and sca-42; see DOOZY-7.").keys).toEqual([
      { key: "SCA", number: 42 },
      { key: "DOOZY", number: 7 },
    ]);
  });

  it("ignores KEY-N inside a longer word or number", () => {
    expect(findCitations("XSCAXYZ-1 a-b-1 SCA-42x SCA-0").keys).toEqual([]);
  });

  it("finds plan refs as words, in branches and titles", () => {
    expect(findCitations("t1.1-upload").planRefs).toEqual(["T1.1"]);
    expect(findCitations("feat/t0.2-banco").planRefs).toEqual(["T0.2"]);
    expect(findCitations("T2.4 — Importação (#22)").planRefs).toEqual(["T2.4"]);
    expect(findCitations("S1.1 spike; T3.1b mapa").planRefs).toEqual(["S1.1", "T3.1b"]);
  });

  it("doesn't find T1.1 inside T1.10, T1.1.2 or v2T1.1", () => {
    expect(findCitations("T1.10 T1.1.2 v2T1.1 xT1.1").planRefs).toEqual(["T1.10", "T1.1.2"]);
  });

  it("reads several texts and skips empty ones", () => {
    expect(findCitations(null, "T2.8", undefined, "DOOZY-8")).toEqual({
      keys: [{ key: "DOOZY", number: 8 }],
      planRefs: ["T2.8"],
    });
  });
});
