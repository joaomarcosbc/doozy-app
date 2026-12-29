import { z } from "zod";

import { createColumnInput, reorderColumnsInput, updateColumnInput } from "@/lib/schemas/column";
import { createProjectInput, updateProjectInput } from "@/lib/schemas/project";
import { ADR_HEAD_CHARS, isAdrFile, MAX_ADRS, parseAdrHeader } from "@/server/brain/health/adr";
import { listProjectActivity } from "@/server/services/activity";
import { expectedBrainFiles, type HealthInputs } from "@/server/services/brain-health";
import { nextTask } from "@/server/services/agent-work";
import { conflict } from "@/server/services/errors";
import { importPlan, PLAN_MAX_CHARS } from "@/server/services/plan-import";
import { getBoard } from "@/server/services/board";
import {
  createColumn,
  deleteColumn,
  reorderColumns,
  updateColumn,
} from "@/server/services/columns";
import {
  archiveProject,
  createProject,
  getProject,
  listProjects,
  unarchiveProject,
  updateProject,
} from "@/server/services/projects";

import { snakeInput } from "../case";
import { endpoint, type Endpoint } from "../endpoint";
import * as S from "../schemas";
import { columnOf, cursor, limit, queryBool } from "./shared";

const createProjectBody = snakeInput(createProjectInput);
const updateProjectBody = snakeInput(updateProjectInput);
const createColumnBody = snakeInput(createColumnInput);
const updateColumnBody = snakeInput(updateColumnInput);
const reorderColumnsBody = snakeInput(reorderColumnsInput);

const tag = "Projects";

const brainSyncBody = z
  .object({
    plan: z.string().max(PLAN_MAX_CHARS).meta({
      description: "The plan file's Markdown (the brain's `produto/Plano-Implementacao.md`)",
    }),
    questions: z.string().max(PLAN_MAX_CHARS).optional().meta({
      description:
        "The questions file's Markdown (`operacao/perguntas-para-o-cliente.md`). Absent: the project's questions stay as they are",
    }),
    decisions: z.string().max(PLAN_MAX_CHARS).optional().meta({
      description:
        "The decisions log's Markdown (`decisoes.md`). Absent: the project's decisions stay as they are",
    }),
    commit_sha: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/i)
      .nullable()
      .optional()
      .meta({ description: "The brain commit the files come from, if known" }),
    brain_files: z
      .object({
        files: z
          .array(z.object({ path: z.string().min(1).max(300), exists: z.boolean() }).strict())
          .max(20),
        adr_dir: z.string().min(1).max(300),
        adrs: z
          .array(
            z
              .object({ path: z.string().min(1).max(300), head: z.string().max(ADR_HEAD_CHARS) })
              .strict(),
          )
          .max(MAX_ADRS)
          .nullable(),
      })
      .strict()
      .optional()
      .meta({
        description:
          "For the brain health rules (T3.2): whether each expected file exists (`AGENTS.md`, `README.md`, the decisions log, the plan) and the start of each ADR in `adr_dir` (null when the folder doesn't exist). Only headers are kept. Absent: the last ones sent stay",
      }),
  })
  .strict();

const CURRENT_PROJECT: Endpoint["current"] = async ({ svc, params, out }) =>
  out.project(await getProject(svc, params.key));
const CURRENT_COLUMN: Endpoint["current"] = async ({ svc, params, out }) =>
  out.column((await columnOf(svc, params.key, params.id)).column);

export const projectEndpoints = [
  endpoint({
    method: "GET",
    path: "/projects",
    operationId: "listProjects",
    tag,
    summary: "List projects",
    description: "Active projects by default, with task counts per status and last activity.",
    scope: "read",
    query: z.object({ archived: queryBool.optional() }).strict(),
    response: S.listOf(S.projectSummaryResponse),
    run: async ({ svc, query, out }) => ({
      data: (await listProjects(svc, { archived: query.archived ?? false })).map(
        out.projectSummary,
      ),
    }),
  }),
  endpoint({
    method: "POST",
    path: "/projects",
    operationId: "createProject",
    tag,
    summary: "Create a project",
    description: "Created with the default columns, one per status.",
    scope: "write",
    body: createProjectBody.wire,
    response: S.projectResponse,
    status: 201,
    idempotent: true,
    run: async ({ svc, body, out }) => {
      const created = await createProject(svc, createProjectBody.toService(body));
      return out.project(await getProject(svc, created.id));
    },
  }),
  endpoint({
    method: "GET",
    path: "/projects/{key}",
    operationId: "getProject",
    tag,
    summary: "Get a project, with its columns",
    description: "`key` is the current key, an old key or the id.",
    scope: "read",
    response: S.projectResponse,
    run: async ({ svc, params, out }) => out.project(await getProject(svc, params.key)),
  }),
  endpoint({
    method: "PATCH",
    path: "/projects/{key}",
    operationId: "updateProject",
    tag,
    summary: "Edit a project",
    description: "Changing the key keeps the old one resolving.",
    scope: "write",
    body: updateProjectBody.wire,
    response: S.projectResponse,
    ifMatch: true,
    current: CURRENT_PROJECT,
    run: async ({ svc, params, body, expectedVersion, out }) => {
      const after = await updateProject(svc, params.key, updateProjectBody.toService(body), {
        expectedVersion,
      });
      return out.project(await getProject(svc, after.id));
    },
  }),
  ...(["archive", "unarchive"] as const).map((verb) =>
    endpoint({
      method: "POST",
      path: `/projects/{key}/${verb}`,
      operationId: `${verb}Project`,
      tag,
      summary: verb === "archive" ? "Archive a project" : "Unarchive a project",
      scope: "write",
      response: S.projectResponse,
      ifMatch: true,
      current: CURRENT_PROJECT,
      run: async ({ svc, params, expectedVersion, out }) => {
        const fn = verb === "archive" ? archiveProject : unarchiveProject;
        const after = await fn(svc, params.key, { expectedVersion });
        return out.project(await getProject(svc, after.id));
      },
    }),
  ),
  endpoint({
    method: "POST",
    path: "/projects/{key}/brain-sync",
    operationId: "syncBrain",
    tag,
    summary: "Import the plan, questions and decisions from uploaded files",
    description:
      "For brains without a GitHub remote (RF-22a): send the plan's content, and optionally the questions and decisions files, and they go through the same import as a GitHub brain. Refused (409) when the project's brain is on GitHub. Atomic: the whole plan, questions and decisions apply or nothing changes. Reimporting keeps each card's status, column, order, labels, comments and checklist; questions and decisions sent replace the project's copy.",
    scope: "write",
    body: brainSyncBody,
    response: S.planImportResponse,
    run: async ({ svc, params, body, out }) => {
      const project = await getProject(svc, params.key);
      // A GitHub brain's plan comes from GitHub; an upload would be overwritten by the next push.
      if (project.brainSource === "github") {
        throw conflict("The project's brain is on GitHub; its plan is imported from there", {
          reason: "brain_on_github",
        });
      }
      // Saved inside the import's transaction (it fails, they aren't kept), before the health
      // run that ends it reads them.
      const expected = expectedBrainFiles(project);
      const health: HealthInputs | undefined = body.brain_files && {
        brain: {
          source: "upload",
          repo: null,
          files: body.brain_files.files.filter((f) => expected.includes(f.path)),
          adrDir: body.brain_files.adr_dir,
          adrs: body.brain_files.adrs
            ? body.brain_files.adrs
                .filter((a) => isAdrFile(a.path.split("/").pop() ?? ""))
                .map((a) => parseAdrHeader(a.path, a.head))
            : null,
        },
      };
      return out.planImport(
        await importPlan(
          svc,
          project.id,
          {
            markdown: body.plan,
            source: "upload",
            commitSha: body.commit_sha ?? null,
            planPath: project.planPath,
            questions:
              body.questions === undefined
                ? null
                : { markdown: body.questions, path: project.questionsPath },
            decisions:
              body.decisions === undefined
                ? null
                : { markdown: body.decisions, path: project.decisionsPath },
          },
          { health },
        ),
      );
    },
  }),
  endpoint({
    method: "GET",
    path: "/projects/{key}/board",
    operationId: "getBoard",
    tag,
    summary: "The board: columns in order, each with its cards in board order",
    description:
      "Archived cards are left out. Card ids here are what `after_id` / `before_id` refer to when moving.",
    scope: "read",
    response: S.boardResponse,
    run: async ({ svc, params, out }) => out.board(await getBoard(svc, params.key)),
  }),
  endpoint({
    method: "GET",
    path: "/projects/{key}/next-task",
    operationId: "nextTask",
    tag: "Agents",
    summary: "The card to work on next, by rule",
    description:
      "The first open card, in order of phase (the plan's), then the plan ref's phase and task numbers (T2.10 → 2, 10), then card number, that is not done in the plan (a divergence), not blocked, has every dependency done (in Doozy or in the plan; archived ones don't count), has no open pendency (one citing no question, or a question not answered), is not in review and is not taken (in progress with someone else as assignee who did something on it in the last 24 h, or in progress with no assignee). `reason` says why; `skipped`, why not the cards before it. Doesn't claim it: call claim next.",
    scope: "read",
    response: S.nextTaskResponse,
    run: async ({ svc, params, out }) => {
      const next = await nextTask(svc, params.key);
      return {
        task: next.task ? out.taskDetail(next.task) : null,
        reason: next.reason,
        skipped: next.skipped.map((s) => ({
          ref: s.ref,
          plan_ref: s.planRef,
          title: s.title,
          why: s.why,
        })),
      };
    },
  }),
  endpoint({
    method: "GET",
    path: "/projects/{key}/activity",
    operationId: "listProjectActivity",
    tag,
    summary: "A project's history",
    description: "Every change to the project, its columns and its cards, newest first.",
    scope: "read",
    query: z.object({ limit, cursor }).strict(),
    response: S.listOf(S.activityResponse, true),
    run: async ({ svc, params, query, out }) => {
      const page = await listProjectActivity(svc, params.key, query);
      return { data: page.items.map(out.activity), next_cursor: page.nextCursor };
    },
  }),
  endpoint({
    method: "GET",
    path: "/projects/{key}/columns",
    operationId: "listColumns",
    tag: "Columns",
    summary: "A project's columns, in order",
    scope: "read",
    response: S.listOf(S.columnResponse),
    run: async ({ svc, params, out }) => ({
      data: (await getProject(svc, params.key)).columns.map(out.column),
    }),
  }),
  endpoint({
    method: "POST",
    path: "/projects/{key}/columns",
    operationId: "createColumn",
    tag: "Columns",
    summary: "Add a column",
    description: "Goes to the end. Every column maps to one of the fixed statuses.",
    scope: "write",
    body: createColumnBody.wire,
    response: S.columnResponse,
    status: 201,
    idempotent: true,
    run: async ({ svc, params, body, out }) =>
      out.column(await createColumn(svc, params.key, createColumnBody.toService(body))),
  }),
  endpoint({
    method: "PUT",
    path: "/projects/{key}/columns/order",
    operationId: "reorderColumns",
    tag: "Columns",
    summary: "Reorder the columns",
    description: "`column_ids`: every column of the project, in the new order.",
    scope: "write",
    body: reorderColumnsBody.wire,
    response: S.listOf(S.columnResponse),
    run: async ({ svc, params, body, out }) => ({
      data: (await reorderColumns(svc, params.key, reorderColumnsBody.toService(body))).map(
        out.column,
      ),
    }),
  }),
  endpoint({
    method: "PATCH",
    path: "/projects/{key}/columns/{id}",
    operationId: "updateColumn",
    tag: "Columns",
    summary: "Rename a column or change its status",
    description:
      "The status can only change while the column is empty and not the last of its status.",
    scope: "write",
    body: updateColumnBody.wire,
    response: S.columnResponse,
    ifMatch: true,
    current: CURRENT_COLUMN,
    run: async ({ svc, params, body, expectedVersion, out }) => {
      await columnOf(svc, params.key, params.id);
      return out.column(
        await updateColumn(svc, params.id, updateColumnBody.toService(body), { expectedVersion }),
      );
    },
  }),
  endpoint({
    method: "DELETE",
    path: "/projects/{key}/columns/{id}",
    operationId: "deleteColumn",
    tag: "Columns",
    summary: "Delete an empty column",
    description: "Refused for a column with cards or the last one of its status.",
    scope: "write",
    response: null,
    ifMatch: true,
    current: CURRENT_COLUMN,
    run: async ({ svc, params, expectedVersion }) => {
      await columnOf(svc, params.key, params.id);
      await deleteColumn(svc, params.id, { expectedVersion });
    },
  }),
];
