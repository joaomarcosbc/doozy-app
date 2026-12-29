import { z } from "zod";

import { SUGGESTION_STATES, TASK_PRIORITIES, TASK_STATUSES } from "@/lib/domain";
import { listQuestions, QUESTION_FILTER_STATES } from "@/server/services/brain-content";
import { listDigests } from "@/server/services/digests";
import { listAllLabels } from "@/server/services/labels";
import { searchTasks } from "@/server/services/search";
import { listSuggestions } from "@/server/services/suggestions";
import { getToday } from "@/server/services/today";

import { endpoint } from "../endpoint";
import * as S from "../schemas";

export const searchQuery = z
  .object({
    q: z.string().max(200).optional(),
    project: z.string().min(1).optional(),
    status: z.enum(TASK_STATUSES).optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    label: z.string().min(1).max(40).optional(),
    archived: z.enum(["include", "exclude", "only"]).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const questionsQuery = z
  .object({
    project: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .meta({ description: "A project key; without it, every active project" }),
    waiting_on: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .optional()
      .meta({ description: "A word of `Quem`, e.g. `J` (João): his questions" }),
    state: z.enum(QUESTION_FILTER_STATES).optional().meta({
      description: "Default `unanswered` (open or partial); `all` for every question",
    }),
  })
  .strict();

export const suggestionsQuery = z
  .object({
    project: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .meta({ description: "A project key; without it, every project" }),
    state: z
      .enum([...SUGGESTION_STATES, "resolved", "all"])
      .optional()
      .meta({ description: "Default `pending`; `resolved` = accepted, edited or dismissed" }),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();

export const digestsQuery = z
  .object({
    project: z.string().min(1).max(80).optional().meta({
      description: "A project key, or `general` for the general digest; without it, every digest",
    }),
    week: z.iso.date().optional().meta({ description: "A Monday (`YYYY-MM-DD`): only that week" }),
    weeks: z.coerce
      .number()
      .int()
      .min(1)
      .max(52)
      .default(8)
      .meta({ description: "How many of the newest weeks (default 8)" }),
  })
  .strict();

export const miscEndpoints = [
  endpoint({
    method: "GET",
    path: "/me",
    operationId: "getMe",
    tag: "Me",
    summary: "Who is calling",
    description: "The token (name and scope) or João's session.",
    scope: "read",
    response: S.meResponse,
    run: async ({ svc, out }) => out.me(svc.actor),
  }),
  endpoint({
    method: "GET",
    path: "/today",
    operationId: "getToday",
    tag: "Today",
    summary: "Hoje: what needs attention today",
    description:
      "In progress, blocked, overdue, due within 3 days, and the Inbox, grouped by project. Done cards never show.",
    scope: "read",
    response: S.todayResponse,
    run: async ({ svc, out }) => out.today(await getToday(svc)),
  }),
  endpoint({
    method: "GET",
    path: "/search",
    operationId: "search",
    tag: "Search",
    summary: "Search cards",
    description:
      "Words over title, description and comments (Portuguese, accents ignored; the last word as a prefix), or a KEY-N / INBOX-N, which comes first. Archived cards are included by default.",
    scope: "read",
    query: searchQuery,
    response: S.listOf(S.searchResultResponse),
    run: async ({ svc, query, out }) => ({
      data: (await searchTasks(svc, query)).map(out.searchResult),
    }),
  }),
  endpoint({
    method: "GET",
    path: "/questions",
    operationId: "listQuestions",
    tag: "Brain",
    summary: "Questions from the brains",
    description:
      "The questions in each project's brain (PRD 5.10), read with the plan, in project then file order. By default only the unanswered ones (open or partial). `waiting_on=J` is João's queue, \"Precisa de mim\". Read-only: answer them in the brain.",
    scope: "read",
    query: questionsQuery,
    response: S.listOf(S.questionResponse),
    run: async ({ svc, query, out }) => ({
      data: (
        await listQuestions(svc, {
          project: query.project,
          waitingOn: query.waiting_on,
          state: query.state,
        })
      ).map(out.question),
    }),
  }),
  endpoint({
    method: "GET",
    path: "/suggestions",
    operationId: "listSuggestions",
    tag: "Suggestions",
    summary: "Suggestions from the AI and the rules",
    description:
      "What the AI (or Doozy's rules) proposes (PRD 5.14), newest first; by default the pending ones. Read-only: only João accepts, edits or dismisses a suggestion, in the app.",
    scope: "read",
    query: suggestionsQuery,
    response: S.listOf(S.suggestionResponse),
    run: async ({ svc, query, out }) => ({
      data: (
        await listSuggestions(svc, {
          project: query.project,
          state: query.state,
          limit: query.limit,
        })
      ).map(out.suggestion),
    }),
  }),
  endpoint({
    method: "GET",
    path: "/digests",
    operationId: "listDigests",
    tag: "Digests",
    summary: "Weekly digests",
    description:
      "The weekly digests (RF-44), newest week first, the general one first in each week: what was done, what is blocked, next steps, risks and the suggestions they made, plus the projects stalled for more than 14 days (from data, no AI). Made every Monday for the previous week (Monday to Sunday, America/Sao_Paulo) for each project with AI analysis on, and one general. Read-only: generating one again is João's, in the app.",
    scope: "read",
    query: digestsQuery,
    response: S.listOf(S.digestResponse),
    run: async ({ svc, query, out }) => ({
      data: (
        await listDigests(svc, { project: query.project, week: query.week, weeks: query.weeks })
      ).map(out.digest),
    }),
  }),
  endpoint({
    method: "GET",
    path: "/labels",
    operationId: "listLabels",
    tag: "Labels",
    summary: "Labels",
    description:
      "One project's (`project`) or every project's. Labels are created by tagging cards.",
    scope: "read",
    query: z.object({ project: z.string().min(1).optional() }).strict(),
    response: S.listOf(S.labelResponse),
    run: async ({ svc, query, out }) => ({
      data: (await listAllLabels(svc, { project: query.project })).map(out.label),
    }),
  }),
];
