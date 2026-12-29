import { suggestCriteria, suggestNextTask, suggestSplit } from "@/server/services/ai-actions";
import type { AiActionResult } from "@/server/services/ai-actions";
import { MAX_GAPS, suggestGaps } from "@/server/services/gap-analysis";

import { endpoint, type Endpoint } from "../endpoint";
import type { Serializers } from "../serialize";
import * as S from "../schemas";

// T3.5 (RF-46, RF-47): AI actions that only create suggestions. Write scope (they spend the
// month's AI budget and write suggestions); applying a suggestion stays João's, in the app.

const tag = "AI";

const COMMON =
  " Creates pending suggestions only: nothing changes until João accepts one in the app. Needs a write token and the project's AI analysis on (`conflict` with `details.reason`: `ai_not_enabled`, `ai_project_archived`, `ai_not_configured`, `ai_model_unpriced`, `ai_budget_reached`, `ai_invalid_output`, `ai_failed`, `ai_request_too_large`, `ai_brain_shared` for a plan card whose plan file a project with AI off also uses, `ai_sources_changed` when what the gap analysis read stopped being allowed while it read). A pending suggestion from an earlier run that still applies is returned instead (`reused`, no cost); one that no longer applies is closed as obsolete and the model asked again. Sends the project's brain and GitHub context plus the cards asked about (see docs/ai.md).";

const resultOf = (r: AiActionResult, out: Serializers) => ({
  suggestions: r.suggestions.map(out.suggestion),
  reused: r.reused,
  created: r.created,
  skipped: r.skipped,
  run: r.run ? { id: r.run.id, status: r.run.status, cost_usd: Number(r.run.costUsd) } : null,
});

export const aiEndpoints: Endpoint[] = [
  endpoint({
    method: "POST",
    path: "/projects/{key}/suggestions/next-task",
    operationId: "suggestNextTask",
    tag,
    summary: "Ask the AI which card should be next",
    description:
      "The first ready cards by next_task's rule (up to 5) go to the model, which picks one weighing priority, due date, risk, dependencies and the brain's questions, and says why. The suggestion is `move_task` to todo when the pick is in the backlog, otherwise a `note` about it. Sends each candidate's title (manual ones too), status, priority, due date and done dependencies; a dependency in a project with AI off only as a count. `conflict` `no_ready_task` when no card is ready; nothing is sent then." +
      COMMON,
    scope: "write",
    response: S.aiActionResponse,
    run: async ({ svc, params, out, ai }) =>
      resultOf(await suggestNextTask(svc, ai(), params.key), out),
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/suggestions/split",
    operationId: "suggestSplit",
    tag,
    summary: "Ask the AI to split a card into subtasks",
    description:
      "One `split_task` suggestion with 2 to 6 parts in the plan's format (title, prompt as description, acceptance criteria as checklist). Accepting creates the parts in the card's project and comments on the card; the card stays. Sends the card's title, plan prompt, criteria and pendencies, checklist and, for a manual card, its description. `conflict`: `task_in_inbox`, `card_archived`, `card_done`." +
      COMMON,
    scope: "write",
    response: S.aiActionResponse,
    run: async ({ svc, params, out, ai }) =>
      resultOf(await suggestSplit(svc, ai(), params.ref), out),
  }),
  endpoint({
    method: "POST",
    path: "/tasks/{ref}/suggestions/criteria",
    operationId: "suggestCriteria",
    tag,
    summary: "Ask the AI to write a card's acceptance criteria",
    description:
      "One `add_criteria` suggestion with 1 to 10 verifiable criteria; accepting adds them to the card's checklist. For manual cards, or plan cards whose plan has no criteria (`conflict` `criteria_in_plan` otherwise: the brain owns them). Sends the same card content as split. `conflict`: `task_in_inbox`, `card_archived`." +
      COMMON,
    scope: "write",
    response: S.aiActionResponse,
    run: async ({ svc, params, out, ai }) =>
      resultOf(await suggestCriteria(svc, ai(), params.ref), out),
  }),
  endpoint({
    method: "POST",
    path: "/projects/{key}/suggestions/gaps",
    operationId: "suggestGaps",
    tag,
    summary: "Ask the AI what the project is missing",
    description:
      `"O que está faltando" (RF-45): the model compares the brain (PRD, plan, ADRs, questions, latest health run) with the app repo (file tree, README, CLAUDE.md, AGENTS.md, package.json, CI workflows; default branch's CI) and proposes up to ${MAX_GAPS} concrete gaps (tests, ci, deploy, security, lgpd, adr, other). Each is a \`create_task\` suggestion (origin \`gap_analysis\`) with the justification and a card in the plan's format (prompt as description, criteria as checklist). GitHub is read only from the project's own repos, never one an AI-off or archived project also uses; an upload brain sends no PRD or ADR texts. A gap João dismissed or accepted (same card title) is never saved again; one still pending is returned as it is; earlier pending gaps the model says are resolved are closed as obsolete (\`obsoleted\`). \`reused\` is always false. \`conflict\` \`gap_no_sources\` when the project has neither brain nor app repo.` +
      COMMON.replace(/ A pending suggestion from an earlier run.*?asked again\./, ""),
    scope: "write",
    response: S.gapAnalysisResponse,
    run: async ({ svc, params, out, ai, github }) => {
      const r = await suggestGaps(svc, ai(), params.key, { github: github() });
      return { ...resultOf(r, out), obsoleted: r.obsoleted };
    },
  }),
];
