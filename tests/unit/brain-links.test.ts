import { describe, expect, it } from "vitest";

import { brainLinkUrl, questionHref, questionRefs } from "@/lib/plan";

const github = { source: "github", repo: "joaomarcosbc/horta-brain" };

describe("brainLinkUrl (ADR links in decisoes.md)", () => {
  it("resolves a relative link from the decisions file's folder, on GitHub", () => {
    expect(brainLinkUrl(github, "decisoes.md", "arquitetura/adr/0002-rega.md")).toBe(
      "https://github.com/joaomarcosbc/horta-brain/blob/HEAD/arquitetura/adr/0002-rega.md",
    );
    expect(brainLinkUrl(github, "operacao/decisoes.md", "../adr/0001 placa.md#contexto")).toBe(
      "https://github.com/joaomarcosbc/horta-brain/blob/HEAD/adr/0001%20placa.md#contexto",
    );
    expect(brainLinkUrl(github, "operacao/decisoes.md", "/adr/1.md")).toBe(
      "https://github.com/joaomarcosbc/horta-brain/blob/HEAD/adr/1.md",
    );
    expect(brainLinkUrl(github, null, "./adr/1.md")).toBe(
      "https://github.com/joaomarcosbc/horta-brain/blob/HEAD/adr/1.md",
    );
  });

  it("keeps http(s) links; refuses other schemes, anchors and paths above the repo", () => {
    expect(brainLinkUrl(github, "decisoes.md", "https://example.com/x")).toBe(
      "https://example.com/x",
    );
    for (const href of [
      "javascript:alert(1)",
      "mailto:a@b.c",
      "#topo",
      "//evil.test/x",
      "../x.md",
    ]) {
      expect(brainLinkUrl(github, "decisoes.md", href), href).toBeNull();
    }
  });

  it("an uploaded brain has no URL for relative links", () => {
    expect(brainLinkUrl({ source: "upload", repo: null }, "decisoes.md", "adr/1.md")).toBeNull();
    expect(brainLinkUrl({ source: "upload", repo: null }, "decisoes.md", "https://a.b/")).toBe(
      "https://a.b/",
    );
  });
});

describe("questions in the app", () => {
  it("links to the Perguntas tab; an answered one asks for every question", () => {
    expect(questionHref("HORTA", "P3", "open")).toBe("/projects/HORTA/questions#P3");
    expect(questionHref("HORTA", "P2", "answered")).toBe("/projects/HORTA/questions?state=all#P2");
  });

  it("a pendency cites P<n> as a word", () => {
    expect(questionRefs("esperar P3 e P12 (P3 de novo); não APP1 nem P3a")).toEqual(["P3", "P12"]);
  });
});
