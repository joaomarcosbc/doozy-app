import { describe, expect, it } from "vitest";

import { buildAgentPrompt, type AgentPromptInput } from "@/lib/agent-prompt";
import { brainFileUrl, planTaskTitle, questionRefs } from "@/lib/plan";

const base: AgentPromptInput = {
  ref: "HORTA-7",
  title: "T0.2 — Banco de dados",
  planRef: "T0.2",
  project: { name: "Horta" },
  brain: { source: "github", repo: "exemplo/horta-brain", localPath: "~/dev/horta/brain" },
  planPrompt: "Modele canteiros, plantas e regas.\nGere as migrations.",
  descriptionMd: "Descrição do cartão.",
  planCriteria: [
    { text: "O banco novo já nasce com as tabelas.", done: true },
    { text: "Um teste recusa rega sem canteiro.", done: false },
  ],
  checklist: [{ text: "Revisar índices", done: false }],
  planPendencies: ["**PENDÊNCIA:** quem pode apagar um canteiro? Ver P3."],
};

describe("buildAgentPrompt (PRD 5.13)", () => {
  it("follows the PRD template", () => {
    expect(buildAgentPrompt({ ...base, questionState: (q) => (q === "P3" ? "aberta" : undefined) }))
      .toBe(`Trabalhe na tarefa T0.2 — Banco de dados do projeto Horta (HORTA-7 no Doozy).

Antes de começar, leia ~/dev/horta/brain/AGENTS.md, o project-context e o PRD.

Modele canteiros, plantas e regas.
Gere as migrations.

Critérios de aceite:
- [x] O banco novo já nasce com as tabelas.
- [ ] Um teste recusa rega sem canteiro.
- [ ] Revisar índices

Pendências:
- quem pode apagar um canteiro? Ver P3. (P3: aberta)

Ao começar, chame claim_task("HORTA-7") no MCP do Doozy. Cite T0.2 no nome da branch e no título do PR: é assim que o PR se liga ao cartão (senão, chame link_pull_request).`);
  });

  it("uses the description when the plan has no prompt, and drops empty blocks", () => {
    const text = buildAgentPrompt({
      ...base,
      planPrompt: null,
      planCriteria: [],
      checklist: [],
      planPendencies: null,
    });
    expect(text).toContain("\n\nDescrição do cartão.\n\n");
    expect(text).not.toContain("Critérios de aceite:");
    expect(text).not.toContain("Pendências:");
  });

  it("cites the card ref for a card that isn't from a plan", () => {
    const text = buildAgentPrompt({
      ...base,
      title: "Trocar a bomba",
      planRef: null,
      planPrompt: null,
      planCriteria: null,
      planPendencies: null,
    });
    expect(text.split("\n")[0]).toBe(
      "Trabalhe na tarefa Trocar a bomba do projeto Horta (HORTA-7 no Doozy).",
    );
    expect(text).toMatch(/Cite HORTA-7 no nome da branch e no título do PR: /);
    expect(text).not.toContain("Cite null");
  });

  it("points at the brain repo, or the brain in general, without a local path", () => {
    const github = buildAgentPrompt({ ...base, brain: { ...base.brain, localPath: null } });
    expect(github).toContain("leia o AGENTS.md do brain (exemplo/horta-brain), o project-context");
    const upload = buildAgentPrompt({
      ...base,
      brain: { source: "upload", repo: null, localPath: "  " },
    });
    expect(upload).toContain("leia o AGENTS.md do brain do projeto, o project-context");
    const slash = buildAgentPrompt({ ...base, brain: { ...base.brain, localPath: "/b/" } });
    expect(slash).toContain("leia /b/AGENTS.md,");
  });

  it("leaves a pendency without a known question state as it is", () => {
    expect(buildAgentPrompt(base)).toContain("- quem pode apagar um canteiro? Ver P3.\n");
  });

  it("puts multi-line criteria on one bullet and drops an emoji lead-in", () => {
    const text = buildAgentPrompt({
      ...base,
      planCriteria: [{ text: "Primeira linha\n  continua", done: false }],
      checklist: [],
      planPendencies: ["**⚠️ PENDÊNCIA:** algo."],
    });
    expect(text).toContain("Critérios de aceite:\n- [ ] Primeira linha continua\n");
    expect(text).toContain("Pendências:\n- algo.\n");
  });

  it("doesn't repeat a ref that is the whole title", () => {
    expect(buildAgentPrompt({ ...base, title: "T0.2" }).split("\n")[0]).toBe(
      "Trabalhe na tarefa T0.2 do projeto Horta (HORTA-7 no Doozy).",
    );
  });

  it("keeps what a pendency's lead-in names, on one line", () => {
    const text = buildAgentPrompt({
      ...base,
      planPendencies: ["**PENDÊNCIA P7:** qual serviço\nmanda os links?", "Sem lead-in."],
      questionState: () => "respondida",
    });
    expect(text).toContain(
      "Pendências:\n- P7: qual serviço manda os links? (P7: respondida)\n- Sem lead-in.\n",
    );
  });
});

describe("plan helpers", () => {
  it("strips the ref from a plan title", () => {
    expect(planTaskTitle("T0.2 — Banco", "T0.2")).toBe("Banco");
    expect(planTaskTitle("T3.1b: Mapa", "T3.1b")).toBe("Mapa");
    expect(planTaskTitle("Banco", "T0.2")).toBe("Banco");
    expect(planTaskTitle("T0.21 — Outro", "T0.2")).toBe("T0.21 — Outro");
  });

  it("finds the questions a pendency cites", () => {
    expect(questionRefs("Ver P3 e P12, e P3 de novo; não APP3")).toEqual(["P3", "P12"]);
    expect(questionRefs("P007 e P7; P99999999999 não")).toEqual(["P7"]);
  });

  it("links the plan on GitHub only for a GitHub brain", () => {
    expect(
      brainFileUrl({
        brainSource: "github",
        brainRepo: "exemplo/horta-brain",
        planPath: "produto/Plano Implementação.md",
      }),
    ).toBe(
      "https://github.com/exemplo/horta-brain/blob/HEAD/produto/Plano%20Implementa%C3%A7%C3%A3o.md",
    );
    expect(
      brainFileUrl({ brainSource: "upload", brainRepo: null, planPath: "plano.md" }),
    ).toBeNull();
  });
});
