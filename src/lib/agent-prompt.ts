import type { BrainSource } from "./domain";
import { planTaskTitle, questionRefs } from "./plan";

/** What the agent prompt (PRD 5.13) is built from. */
export type AgentPromptInput = {
  /** `KEY-N`. */
  ref: string;
  title: string;
  planRef: string | null;
  project: { name: string };
  brain: { source: BrainSource | null; repo: string | null; localPath: string | null };
  planPrompt: string | null;
  descriptionMd: string;
  planCriteria: Array<{ text: string; done: boolean }> | null;
  checklist: Array<{ text: string; done: boolean }>;
  planPendencies: string[] | null;
  /** The state of a question a pendency cites (`P13`), when the brain's questions are known (T2.7). */
  questionState?: (ref: string) => string | undefined;
};

/**
 * The "Copiar prompt para agente" text (PRD 5.13), also served by `get_task_prompt` (T2.10). Pure:
 * the same card always gives the same text. Blocks with nothing in them are left out, so a card
 * without criteria or pendencies doesn't hand the agent an empty heading.
 */
export function buildAgentPrompt(input: AgentPromptInput): string {
  const rest = input.planRef ? planTaskTitle(input.title, input.planRef) : input.title;
  const name = input.planRef && rest.trim() !== input.planRef ? `${input.planRef} — ${rest}` : rest;
  const blocks: string[] = [
    `Trabalhe na tarefa ${name} do projeto ${input.project.name} (${input.ref} no Doozy).`,
    `Antes de começar, leia ${brainAgentsMd(input.brain)}, o project-context e o PRD.`,
  ];

  const body = input.planPrompt?.trim() || input.descriptionMd.trim();
  if (body) blocks.push(body);

  const criteria = [...(input.planCriteria ?? []), ...input.checklist];
  if (criteria.length > 0) {
    blocks.push(
      [
        "Critérios de aceite:",
        ...criteria.map((c) => `- [${c.done ? "x" : " "}] ${joinLines(c.text)}`),
      ].join("\n"),
    );
  }

  const pendencies = input.planPendencies ?? [];
  if (pendencies.length > 0) {
    const lines = pendencies.map((p) => {
      const states = questionRefs(p)
        .map((q) => {
          const state = input.questionState?.(q);
          return state ? `${q}: ${state}` : null;
        })
        .filter((s): s is string => s !== null);
      return `- ${oneLine(p)}${states.length > 0 ? ` (${states.join("; ")})` : ""}`;
    });
    blocks.push(["Pendências:", ...lines].join("\n"));
  }

  // T2.8: only a PR's title and branch move the card (a mention in the body links it, no more).
  const cite = input.planRef ?? input.ref;
  blocks.push(
    `Ao começar, chame claim_task("${input.ref}") no MCP do Doozy. Cite ${cite} no nome da branch e no título do PR: é assim que o PR se liga ao cartão (senão, chame link_pull_request).`,
  );
  return blocks.join("\n\n");
}

/** Where the agent finds the brain's AGENTS.md: the local path when set, else the repo. */
function brainAgentsMd(brain: AgentPromptInput["brain"]): string {
  const local = brain.localPath?.trim().replace(/\/+$/, "");
  if (local) return `${local}/AGENTS.md`;
  if (brain.source === "github" && brain.repo) return `o AGENTS.md do brain (${brain.repo})`;
  return "o AGENTS.md do brain do projeto";
}

/**
 * A pendency on one bullet line: its lines joined, without the bold `PENDÊNCIA:` lead-in. Whatever
 * the lead-in names is kept (`**PENDÊNCIA P7:** x` → `P7: x`).
 */
function oneLine(text: string): string {
  return text
    .replace(
      /^\*\*\s*(?:\u26A0\uFE0F?\s*)?pend[eêÊ]ncia\s*([^*]*?)\s*:?\s*\*\*\s*:?\s*/iu,
      (_, named: string) => (named ? `${named}: ` : ""),
    )
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

/** A criterion on one bullet line. */
function joinLines(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").trim();
}
