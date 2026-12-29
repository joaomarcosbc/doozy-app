import { suggestCriteria, suggestNextTask, suggestSplit } from "@/server/services/ai-actions";
import type { AiActionResult } from "@/server/services/ai-actions";

import { endpoint, type Endpoint } from "../endpoint";
import type { Serializers } from "../serialize";
import * as S from "../schemas";

// T3.5 (RF-46, RF-47): AI actions that only create suggestions. Write scope (they spend the
// month's AI budget and write suggestions); applying a suggestion stays João's, in the app.

const tag = "AI";

const COMMON =
  " Creates pending suggestions only: nothing changes until João accepts one in the app. Needs a write token and the project's AI analysis on (`conflict` with `details.reason`: `ai_not_enabled`, `project_archived`, `ai_not_configured`, `ai_budget_reached`, `ai_invalid_output`, `ai_failed`). A pending suggestion from an earlier run that still applies is returned instead (`reused`, no cost): dismiss it in the app to ask again.";

const resultOf = (r: AiActionResult, out: Serializers) => ({
  suggestions: r.suggestions.map(out.suggestion),
  reused: r.reused,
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
      "The first ready cards by next_task's rule (up to 5) go to the model, which picks one weighing priority, due date, risk, dependencies and the brain's questions, and says why. The suggestion is `move_task` to todo when the pick is in the backlog, otherwise a `note` naming it. `conflict` (`no_ready_task`) when no card is ready; nothing is sent then." +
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
      "One `split_task` suggestion with 2 to 6 parts in the plan's format (title, prompt as description, acceptance criteria as checklist). Accepting creates the parts in the card's project and comments on the card; the card stays. Project cards only, not done or archived." +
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
      "One `add_criteria` suggestion with 1 to 10 verifiable criteria; accepting adds them to the card's checklist. For manual cards, or plan cards whose plan has no criteria (`conflict` `criteria_in_plan` otherwise: the brain owns them). Not archived." +
      COMMON,
    scope: "write",
    response: S.aiActionResponse,
    run: async ({ svc, params, out, ai }) =>
      resultOf(await suggestCriteria(svc, ai(), params.ref), out),
  }),
];
