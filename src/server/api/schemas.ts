import { z } from "zod";

import {
  ACTOR_TYPES,
  AI_RUN_STATUSES,
  BRAIN_SOURCES,
  PR_REVIEW_STATUSES,
  DIGEST_EMAIL_STATUSES,
  DIGEST_STATUSES,
  QUESTION_STATES,
  REVIEW_VERDICTS,
  SUGGESTION_KINDS,
  SUGGESTION_ORIGINS,
  SUGGESTION_STATES,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TOKEN_SCOPES,
} from "@/lib/domain";

// Response shapes of /api/v1 (PRD 5.6), in snake_case. The OpenAPI document is generated from
// these, and the API tests parse every response with them, so the two can't drift apart.

const id = z.uuid();
const stamp = z.iso.datetime({ offset: true });
const status = z.enum(TASK_STATUSES);
const priority = z.enum(TASK_PRIORITIES);
const statusCounts = z.object(Object.fromEntries(TASK_STATUSES.map((s) => [s, z.int()]))).strict();
export const actor = z
  .object({ type: z.enum(ACTOR_TYPES), id: z.string(), name: z.string() })
  .strict()
  .meta({ id: "Actor" });

export const errorResponse = z
  .object({
    error: z
      .object({
        code: z.string().meta({
          description:
            "not_found, validation_failed, version_conflict, conflict, forbidden, unauthorized, rate_limited, internal_error",
        }),
        message: z.string(),
        details: z.record(z.string(), z.unknown()),
      })
      .strict(),
  })
  .strict()
  .meta({ id: "Error" });

export const meResponse = z
  .object({
    type: z.enum(ACTOR_TYPES),
    id: z.string(),
    name: z.string(),
    scope: z.enum(TOKEN_SCOPES).nullable(),
  })
  .strict()
  .meta({ id: "Me" });

export const columnResponse = z
  .object({
    id,
    project_id: id,
    name: z.string(),
    status,
    position: z.int(),
    version: z.int(),
    created_at: stamp,
    updated_at: stamp,
  })
  .strict()
  .meta({ id: "Column" });

const projectFields = {
  id,
  key: z.string(),
  name: z.string(),
  color: z.string().nullable(),
  icon: z.string().nullable(),
  description: z.string().nullable(),
  archived_at: stamp.nullable(),
  // The link to repos and brain (PRD 5.8), as set on the project's settings page.
  app_repo: z.string().nullable().meta({ description: "owner/name of the app's repo" }),
  brain_source: z
    .enum(BRAIN_SOURCES)
    .nullable()
    .meta({ description: "github: read by the GitHub App; upload: sent to brain-sync" }),
  brain_repo: z.string().nullable(),
  plan_path: z.string().nullable().meta({ description: "Relative to the brain's root" }),
  questions_path: z.string().nullable(),
  decisions_path: z.string().nullable(),
  brain_local_path: z
    .string()
    .nullable()
    .meta({ description: "The brain's folder on João's machine, for the CLI (`~` allowed)" }),
  version: z.int(),
  created_at: stamp,
  updated_at: stamp,
};

export const projectResponse = z
  .object({ ...projectFields, columns: z.array(columnResponse) })
  .strict()
  .meta({ id: "Project" });

export const projectSummaryResponse = z
  .object({ ...projectFields, counts: statusCounts, last_activity_at: stamp.nullable() })
  .strict()
  .meta({ id: "ProjectSummary" });

const projectRef = z.object({ id, key: z.string(), name: z.string() }).strict();

export const boardResponse = z
  .object({
    project: z.object({ ...projectFields }).strict(),
    columns: z.array(
      z
        .object({
          id,
          name: z.string(),
          status,
          position: z.int(),
          version: z.int(),
          cards: z
            .array(
              z
                .object({
                  id,
                  ref: z.string(),
                  url: z.url(),
                  title: z.string(),
                  status,
                  priority,
                  due_date: z.iso.date().nullable(),
                  blocked: z.boolean(),
                  labels: z.array(z.string()),
                  checklist: z.object({ done: z.int(), total: z.int() }).strict(),
                  version: z.int(),
                })
                .strict(),
            )
            .meta({ description: "In board order; use their ids as after_id / before_id" }),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: "Board" });

export const checklistItemResponse = z
  .object({
    id,
    task_id: id,
    text: z.string(),
    done: z.boolean(),
    position: z.int(),
    version: z.int(),
    created_at: stamp,
    updated_at: stamp,
  })
  .strict()
  .meta({ id: "ChecklistItem" });

const taskFields = {
  id,
  ref: z.string().meta({ description: "KEY-N, or INBOX-N while in the Inbox" }),
  url: z.url().meta({ description: "The card in the app" }),
  project: projectRef.nullable(),
  number: z.int().nullable(),
  inbox_number: z.int().nullable(),
  title: z.string(),
  description_md: z.string(),
  status,
  column_id: id.nullable(),
  priority,
  due_date: z.iso.date().nullable(),
  blocked: z.boolean(),
  blocked_reason: z.string().nullable(),
  labels: z.array(z.string()),
  archived_at: stamp.nullable(),
  completed_at: stamp.nullable(),
  version: z.int(),
  created_at: stamp,
  updated_at: stamp,
};

export const taskResponse = z.object(taskFields).strict().meta({ id: "Task" });

export const dependencyResponse = z
  .object({
    id,
    ref: z.string().meta({ description: "KEY-N of the card it waits on" }),
    title: z.string(),
    status,
    plan_ref: z.string().nullable(),
    source: z.enum(["plan", "manual"]).meta({
      description: "plan: follows the brain's plan (change it there); manual: added in Doozy",
    }),
  })
  .strict()
  .meta({ id: "Dependency" });

export const taskLinkResponse = z
  .object({
    id,
    kind: z.enum(["branch", "pr", "commit"]),
    repo: z.string().meta({ description: "owner/name" }),
    ref: z.string().meta({ description: "Branch name, PR number or commit SHA" }),
    url: z.url(),
    title: z.string().nullable(),
    state: z
      .string()
      .nullable()
      .meta({ description: "PR: open, closed or merged; branch: active or deleted" }),
    ci: z
      .enum(["pending", "success", "failure"])
      .nullable()
      .meta({ description: "PRs: aggregate CI of the head commit; null before any check" }),
    updated_at: stamp,
  })
  .strict()
  .meta({ id: "TaskLink" });

export const taskDetailResponse = z
  .object({
    ...taskFields,
    plan_ref: z
      .string()
      .nullable()
      .meta({ description: "The plan task it comes from (T2.4), e.g. T2.6; null if manual" }),
    column: z.object({ id, name: z.string() }).strict().nullable(),
    assignee: actor.nullable().meta({
      description: "Who took the card with claim_task (an agent token, or João); null when nobody",
    }),
    checklist: z.array(checklistItemResponse),
    links: z.array(taskLinkResponse).meta({
      description: "Branches, PRs and commits that cite the card (PRs first)",
    }),
    dependencies: z.array(dependencyResponse).meta({
      description:
        "Cards it waits on (blocked by). An open one is a warning; the card still moves.",
    }),
  })
  .strict()
  .meta({ id: "TaskDetail" });

export const claimResponse = z
  .object({
    task: taskDetailResponse,
    claimed: z.boolean().meta({
      description: "false: you already had it in progress, nothing changed",
    }),
    taken_from: actor.nullable().meta({
      description:
        "Who had it before: an idle claim (24 h without activity), or any claim when João takes it",
    }),
  })
  .strict()
  .meta({ id: "Claim" });

export const nextTaskResponse = z
  .object({
    task: taskDetailResponse.nullable().meta({ description: "null: no card is ready" }),
    reason: z.string().meta({ description: "Why this card, or why none" }),
    skipped: z
      .array(
        z
          .object({
            ref: z.string(),
            plan_ref: z.string().nullable(),
            title: z.string(),
            why: z.array(z.string()),
          })
          .strict(),
      )
      .meta({ description: "Open cards that come before it in order, and why each isn't ready" }),
  })
  .strict()
  .meta({ id: "NextTask" });

export const taskPromptResponse = z
  .object({
    ref: z.string(),
    plan_ref: z.string().nullable(),
    prompt: z.string().meta({ description: "PRD 5.13, the same text as the card's copy button" }),
  })
  .strict()
  .meta({ id: "TaskPrompt" });

export const linkPullRequestResponse = z
  .object({
    task: taskDetailResponse,
    link: taskLinkResponse,
    created: z.boolean().meta({ description: "false: it was linked already" }),
  })
  .strict()
  .meta({ id: "PullRequestLink" });

export const prReviewResponse = z
  .object({
    id,
    task: z.string().meta({ description: "The card, KEY-N" }),
    repo: z.string().meta({ description: "owner/name" }),
    pr_number: z.int(),
    head_sha: z.string().meta({ description: "The commit reviewed" }),
    status: z.enum(PR_REVIEW_STATUSES).meta({
      description:
        "pending/running: queued or in progress; done: commented on the card; failed or skipped: see `error`",
    }),
    trigger: z.enum(["webhook", "manual"]),
    error: z.string().nullable().meta({
      description:
        "Why it failed or was skipped: ai_not_enabled, ai_budget_reached, ai_invalid_output:<why>, head_moved, no_criteria, read_failed…",
    }),
    summary: z.string().nullable(),
    truncated: z
      .boolean()
      .nullable()
      .meta({ description: "The diff sent to the model was cut (a big PR)" }),
    criteria: z.array(
      z
        .object({
          criterion: z.int(),
          text: z.string(),
          verdict: z.enum(REVIEW_VERDICTS),
          reason: z.string(),
          evidence: z.array(
            z.object({ file: z.string(), line: z.int().nullable(), note: z.string() }).strict(),
          ),
        })
        .strict(),
    ),
    comment_id: id.nullable().meta({ description: "The card's comment with the review" }),
    pr_comment: z.string().nullable().meta({
      description:
        "The PR's comment: off (the project's option), fork (a PR from outside the repo: never), posting, posted, no_permission, no_access, failed. Posted once, after the card's comment; never retried",
    }),
    pr_comment_url: z.string().nullable(),
    created_at: stamp,
    finished_at: stamp.nullable(),
  })
  .strict()
  .meta({ id: "PullRequestReview" });

export const reviewPullRequestResponse = z
  .object({
    review: prReviewResponse,
    reused: z.boolean().meta({
      description: "true: this head commit was reviewed already; nothing was sent to the AI",
    }),
  })
  .strict()
  .meta({ id: "PullRequestReviewResult" });

export const commentResponse = z
  .object({
    id,
    task_id: id,
    body_md: z.string(),
    author: actor,
    version: z.int(),
    created_at: stamp,
    edited_at: stamp.nullable(),
  })
  .strict()
  .meta({ id: "Comment" });

export const activityResponse = z
  .object({
    id,
    action: z.string().meta({ description: "task.updated, comment.added, column.created…" }),
    entity_type: z.string(),
    entity_id: z.string().nullable(),
    actor,
    diff: z
      .record(z.string(), z.unknown())
      .nullable()
      .meta({ description: "{ field: { from, to } } for changes; a snapshot for creations" }),
    created_at: stamp,
    task: z
      .object({ ref: z.string(), url: z.url().nullable(), title: z.string() })
      .strict()
      .nullable(),
    suggestion_id: id
      .nullable()
      .meta({ description: "The suggestion this change applied (actor system) or resolved" }),
  })
  .strict()
  .meta({ id: "Activity" });

export const labelResponse = z
  .object({
    id,
    project_id: id,
    project_key: z.string(),
    name: z.string(),
    color: z.string().nullable(),
  })
  .strict()
  .meta({ id: "Label" });

export const searchResultResponse = z
  .object({
    id,
    ref: z.string(),
    url: z.url(),
    title: z.string(),
    status,
    priority,
    project: z.object({ key: z.string(), name: z.string() }).strict().nullable(),
    archived: z.boolean(),
    labels: z.array(z.string()),
    snippet: z.string().nullable().meta({
      description: "Around the match in the description or a comment; matches between ⟦ ⟧",
    }),
    exact: z.boolean().meta({ description: "Found by its KEY-N / INBOX-N" }),
  })
  .strict()
  .meta({ id: "SearchResult" });

const todayReason = z.enum(["in_progress", "blocked", "overdue", "due_soon", "inbox"]);
const todayCounts = z
  .object(Object.fromEntries(todayReason.options.map((r) => [r, z.int()])))
  .strict();

export const todayResponse = z
  .object({
    today: z.iso.date().meta({ description: "The date in America/Sao_Paulo" }),
    counts: todayCounts,
    groups: z.array(
      z
        .object({
          project: z
            .object({
              id,
              key: z.string(),
              name: z.string(),
              icon: z.string().nullable(),
              color: z.string().nullable(),
            })
            .strict()
            .nullable()
            .meta({ description: "null = the Inbox" }),
          counts: todayCounts,
          items: z.array(
            z
              .object({
                id,
                ref: z.string(),
                url: z.url(),
                title: z.string(),
                status,
                priority,
                due_date: z.iso.date().nullable(),
                blocked: z.boolean(),
                blocked_reason: z.string().nullable(),
                reasons: z.array(todayReason),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: "Today" });

/** `{ data: [...] }`, plus `next_cursor` for paginated lists (null on the last page). */
export function listOf<T extends z.ZodType>(item: T, paginated = false) {
  return z
    .object(
      paginated
        ? { data: z.array(item), next_cursor: z.string().nullable() }
        : { data: z.array(item) },
    )
    .strict();
}

export const planImportResponse = z
  .object({
    id,
    project_id: id,
    source: z.enum(["github", "upload"]),
    commit_sha: z.string().nullable(),
    plan_path: z.string().nullable(),
    created: z.int(),
    updated: z.int(),
    removed: z.int(),
    unchanged: z.int(),
    warnings: z.array(
      z
        .object({
          code: z.string(),
          message: z.string(),
          line: z.int(),
          ref: z.string().optional(),
          file: z
            .enum(["questions", "decisions"])
            .optional()
            .meta({ description: "Which file the warning is about; absent = the plan" }),
        })
        .strict(),
    ),
    questions_path: z.string().nullable(),
    question_count: z
      .int()
      .nullable()
      .meta({ description: "Questions read with the plan; null when the file wasn't part of it" }),
    decisions_path: z.string().nullable(),
    decision_count: z
      .int()
      .nullable()
      .meta({ description: "Decisions read with the plan; null when the file wasn't part of it" }),
    actor,
    created_at: stamp,
  })
  .strict()
  .meta({ id: "PlanImport" });

export const questionResponse = z
  .object({
    id,
    ref: z.string().meta({ description: "`P12`, as in the brain's questions file" }),
    url: z.url().meta({ description: "The question in the project's Perguntas tab" }),
    project: z.object({ id, key: z.string(), name: z.string() }).strict(),
    group: z.string().nullable().meta({ description: "The `##` heading above its table" }),
    question_md: z.string(),
    who: z.string().meta({ description: "`Quem` as written, e.g. `J/M`" }),
    waiting_on: z
      .array(z.string())
      .meta({ description: 'The words of `who`, uppercased: `J/M` → `["J", "M"]`' }),
    context_md: z.string().nullable().meta({ description: "`Por que importa`" }),
    answer_md: z.string().nullable(),
    state: z.enum(QUESTION_STATES).meta({
      description: "open (no answer), partial (answer starting with **Parcial), answered",
    }),
    cited_by: z
      .array(z.object({ ref: z.string(), url: z.url(), title: z.string() }).strict())
      .meta({ description: "The project's plan cards whose pendencies cite this question" }),
  })
  .strict()
  .meta({ id: "Question" });

export const suggestionResponse = z
  .object({
    id,
    kind: z.enum(SUGGESTION_KINDS),
    origin: z.enum(SUGGESTION_ORIGINS).meta({
      description: "What made it: brain_health is rules; the others the AI",
    }),
    state: z.enum(SUGGESTION_STATES),
    project: z.object({ id, key: z.string(), name: z.string() }).strict().nullable(),
    task: z
      .object({ ref: z.string(), url: z.url(), title: z.string() })
      .strict()
      .nullable()
      .meta({ description: "The card it is about, if any" }),
    rationale: z.string(),
    action: z
      .record(z.string(), z.unknown())
      .meta({ description: "What accepting does; its shape depends on `kind`" }),
    applied_action: z
      .record(z.string(), z.unknown())
      .nullable()
      .meta({ description: "João's edit, when he changed the action before accepting" }),
    result: z.record(z.string(), z.unknown()).nullable(),
    stale: z.boolean().meta({ description: "The card changed since the suggestion was made" }),
    created_at: stamp,
    resolved_at: stamp.nullable(),
  })
  .strict()
  .meta({ id: "Suggestion" });

export const aiActionResponse = z
  .object({
    suggestions: z.array(suggestionResponse).meta({
      description:
        "The pending suggestions the action left (usually one): new, or an earlier pending one the same. Empty when the model only repeated a dismissed suggestion (`skipped`).",
    }),
    reused: z.boolean().meta({
      description:
        "true: a pending suggestion from an earlier run still applies; it is returned and the model wasn't called",
    }),
    created: z.int().meta({ description: "How many of `suggestions` this call created" }),
    skipped: z.int().meta({
      description: "Proposals not saved because João already dismissed the same one",
    }),
    run: z
      .object({
        id,
        status: z.enum(AI_RUN_STATUSES),
        cost_usd: z.number(),
      })
      .strict()
      .nullable()
      .meta({ description: "The AI call (ai_runs); null when reused" }),
  })
  .strict()
  .meta({ id: "AiActionResult" });

const digestLink = z.object({ ref: z.string(), url: z.url(), title: z.string() }).strict();
const digestItem = z
  .object({
    text: z.string(),
    cards: z.array(digestLink),
    pull_requests: z.array(digestLink),
  })
  .strict();

export const digestResponse = z
  .object({
    id,
    project: z
      .object({ key: z.string(), name: z.string() })
      .strict()
      .nullable()
      .meta({ description: "null for the general digest" }),
    week_start: z.iso.date().meta({ description: "Monday of the week (America/Sao_Paulo)" }),
    status: z.enum(DIGEST_STATUSES),
    error: z.string().nullable(),
    url: z.url(),
    content: z
      .object({
        summary: z.string(),
        done: z.array(digestItem),
        blocked: z.array(digestItem),
        next_steps: z.array(digestItem),
        risks: z.array(digestItem),
      })
      .strict()
      .nullable()
      .meta({ description: "What the AI wrote; null when it wasn't generated (see status)" }),
    stalled: z
      .array(z.object({ key: z.string(), name: z.string(), days: z.int() }).strict())
      .meta({ description: "Projects without movement for more than 14 days, from data (no AI)" }),
    stats: z
      .object({
        cards_created: z.int(),
        cards_done: z.int(),
        cards_moved: z.int(),
        pulls_opened: z.int(),
        pulls_merged: z.int(),
        open_questions: z.int(),
      })
      .strict()
      .nullable(),
    suggestions: z.array(
      z
        .object({
          id,
          kind: z.enum(SUGGESTION_KINDS),
          rationale: z.string(),
          project_key: z.string().nullable(),
        })
        .strict(),
    ),
    cost_usd: z.number(),
    ai_run_ids: z.array(id),
    email_status: z.enum(DIGEST_EMAIL_STATUSES).nullable(),
    generated_at: stamp,
  })
  .strict()
  .meta({ id: "Digest" });
export const gapAnalysisResponse = aiActionResponse
  .extend({
    obsoleted: z.int().meta({
      description:
        "Earlier pending gap suggestions the model said are resolved: closed as obsolete (dismissed by the system, free to come back)",
    }),
  })
  .strict()
  .meta({ id: "GapAnalysisResult" });
