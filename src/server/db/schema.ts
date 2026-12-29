import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  type AnyPgColumn,
  check,
  customType,
  foreignKey,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  ACTOR_TYPES,
  AI_PURPOSES,
  AI_RUN_STATUSES,
  BRAIN_SOURCES,
  CI_STATES,
  DEPENDENCY_SOURCES,
  DIGEST_EMAIL_STATUSES,
  DIGEST_STATUSES,
  QUESTION_STATES,
  LINK_KINDS,
  PR_REVIEW_STATUSES,
  SUGGESTION_KINDS,
  SUGGESTION_ORIGINS,
  SUGGESTION_STATES,
  TASK_PRIORITIES,
  TASK_SOURCES,
  TASK_STATUSES,
  TOKEN_SCOPES,
} from "@/lib/domain";
import type { HealthRuleResult } from "@/lib/brain-health"; // types only
import type { DigestContent, DigestStats, DigestSuggestion, StalledProject } from "@/lib/digest";

// PRD §6.

export const taskStatus = pgEnum("task_status", TASK_STATUSES);
export const taskPriority = pgEnum("task_priority", TASK_PRIORITIES);
export const actorType = pgEnum("actor_type", ACTOR_TYPES);
export const tokenScope = pgEnum("token_scope", TOKEN_SCOPES);
export const taskSource = pgEnum("task_source", TASK_SOURCES);
export const dependencySource = pgEnum("dependency_source", DEPENDENCY_SOURCES);
export const brainSource = pgEnum("brain_source", BRAIN_SOURCES);
export const questionState = pgEnum("question_state", QUESTION_STATES);
export const linkKind = pgEnum("link_kind", LINK_KINDS);
export const ciState = pgEnum("ci_state", CI_STATES);
export const suggestionKind = pgEnum("suggestion_kind", SUGGESTION_KINDS);
export const suggestionOrigin = pgEnum("suggestion_origin", SUGGESTION_ORIGINS);
export const suggestionState = pgEnum("suggestion_state", SUGGESTION_STATES);
export const aiPurpose = pgEnum("ai_purpose", AI_PURPOSES);
export const aiRunStatus = pgEnum("ai_run_status", AI_RUN_STATUSES);
export const prReviewStatus = pgEnum("pr_review_status", PR_REVIEW_STATUSES);
export const digestStatus = pgEnum("digest_status", DIGEST_STATUSES);
export const digestEmailStatus = pgEnum("digest_email_status", DIGEST_EMAIL_STATUSES);

/** `INBOX-N` numbers for tasks without a project (PRD 5.3). */
export const inboxNumberSeq = pgSequence("inbox_number_seq");

/**
 * Fractional-index rank (PRD 5.2). Keys are compared byte by byte, so the column uses the "C"
 * collation; a locale collation would order "Z" and "a" differently from the generator.
 */
const rankText = customType<{ data: string }>({
  dataType: () => 'text COLLATE "C"',
});

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

/** Optimistic concurrency (PRD 5.5): incremented on every update by the service layer. */
const version = integer("version").notNull().default(1);

const KEY_CHECK = (column: string) => sql.raw(`${column} ~ '^[A-Z]{2,6}$'`);

// Auth tables (Better Auth, T0.3). Column names follow the PRD; the Better Auth field mapping lives in
// src/server/auth/auth.ts. Only João's account ever gets a row (ADR-0005).

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  githubLogin: text("github_login").unique(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  avatarUrl: text("avatar_url"),
  ...timestamps,
});

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    ...timestamps,
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/** OAuth accounts linked to a user (GitHub only). Provider tokens are encrypted by Better Auth. */
export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    ...timestamps,
  },
  (t) => [
    index("accounts_user_idx").on(t.userId),
    uniqueIndex("accounts_provider_account_idx").on(t.providerId, t.accountId),
  ],
);

/** Short-lived values (OAuth state, PKCE verifier). */
export const verifications = pgTable(
  "verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    key: text("key").notNull().unique(),
    name: text("name").notNull(),
    color: text("color"),
    icon: text("icon"),
    description: text("description"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    automationEnabled: boolean("automation_enabled").notNull().default(true),
    aiEnabled: boolean("ai_enabled").notNull().default(false),
    /**
     * The criteria reviewer (T3.6) also comments on the PR, not only on the card. Off by default;
     * needs the App's Pull requests write permission (docs/github-app.md).
     */
    reviewCommentOnPr: boolean("review_comment_on_pr").notNull().default(false),
    appRepo: text("app_repo"),
    brainSource: brainSource("brain_source"),
    brainRepo: text("brain_repo"),
    planPath: text("plan_path"),
    questionsPath: text("questions_path"),
    decisionsPath: text("decisions_path"),
    brainLocalPath: text("brain_local_path"),
    nextTaskNumber: integer("next_task_number").notNull().default(1),
    version,
    ...timestamps,
  },
  () => [check("projects_key_format", KEY_CHECK("key"))],
);

/**
 * Every key a project has had, **including the current one** (PRD 5.3: old keys keep resolving).
 * The primary key makes keys unique across projects and history; the project service writes the
 * current key here on create and rename, in the same transaction as `projects.key`.
 */
export const projectKeyAliases = pgTable(
  "project_key_aliases",
  {
    key: text("key").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    check("project_key_aliases_key_format", KEY_CHECK("key")),
    index("project_key_aliases_project_idx").on(t.projectId),
  ],
);

export const columns = pgTable(
  "columns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    status: taskStatus("status").notNull(),
    position: integer("position").notNull(),
    version,
    ...timestamps,
  },
  (t) => [
    index("columns_project_position_idx").on(t.projectId, t.position),
    // Target of the tasks (column_id, project_id) foreign key.
    // Target of the tasks (column_id, project_id, status) foreign key. A table constraint, not an
    // index, so it exists before drizzle-kit creates the foreign key.
    unique("columns_id_project_status_unique").on(t.id, t.projectId, t.status),
  ],
);

/** Plan phases (`FASE 0`) imported from the brain (phase 2). Read-only for users, so no `version`. */
export const epics = pgTable(
  "epics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    planRef: text("plan_ref").notNull(),
    title: text("title").notNull(),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("epics_project_plan_ref_idx").on(t.projectId, t.planRef)],
);

export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null = Inbox. */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    number: integer("number"),
    inboxNumber: integer("inbox_number"),
    title: text("title").notNull(),
    descriptionMd: text("description_md").notNull().default(""),
    status: taskStatus("status").notNull().default("backlog"),
    columnId: uuid("column_id"),
    rank: rankText("rank"),
    priority: taskPriority("priority").notNull().default("none"),
    dueDate: date("due_date"),
    blocked: boolean("blocked").notNull().default(false),
    blockedReason: text("blocked_reason"),
    epicId: uuid("epic_id").references(() => epics.id, { onDelete: "set null" }),
    assigneeType: actorType("assignee_type"),
    assigneeId: text("assignee_id"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    source: taskSource("source").notNull().default("manual"),
    // Plan fields (phase 2). Null for manual tasks.
    planRef: text("plan_ref"),
    planPrompt: text("plan_prompt"),
    planCriteria: jsonb("plan_criteria").$type<Array<{ text: string; done: boolean }>>(),
    planPendencies: jsonb("plan_pendencies").$type<string[]>(),
    planNotes: text("plan_notes"),
    planDone: boolean("plan_done"),
    planDoneAt: date("plan_done_at"),
    planRemovedAt: timestamp("plan_removed_at", { withTimezone: true }),
    version,
    ...timestamps,
  },
  (t) => [
    uniqueIndex("tasks_project_number_idx").on(t.projectId, t.number),
    uniqueIndex("tasks_inbox_number_idx").on(t.inboxNumber),
    uniqueIndex("tasks_project_plan_ref_idx")
      .on(t.projectId, t.planRef)
      .where(sql`${t.planRef} IS NOT NULL`),
    // PRD 5.2: no two cards share a position in a column (T1.4).
    uniqueIndex("tasks_column_rank_idx").on(t.columnId, t.rank),
    // PRD 5.1: the column belongs to the task's project and the task's status is the column's.
    // Deleting a non-empty column, or changing its status, is refused.
    foreignKey({
      name: "tasks_column_fk",
      columns: [t.columnId, t.projectId, t.status],
      foreignColumns: [columns.id, columns.projectId, columns.status],
    }).onDelete("restrict"),
    index("tasks_project_status_idx").on(t.projectId, t.status),
    // A project task has a number, a column and a rank; an Inbox task has none of them.
    check(
      "tasks_project_or_inbox",
      sql`(${t.projectId} IS NOT NULL AND ${t.number} IS NOT NULL AND ${t.columnId} IS NOT NULL AND ${t.rank} IS NOT NULL AND ${t.inboxNumber} IS NULL)
       OR (${t.projectId} IS NULL AND ${t.number} IS NULL AND ${t.columnId} IS NULL AND ${t.inboxNumber} IS NOT NULL)`,
    ),
    // PRD 5.1: entering done sets completed_at, leaving it clears it.
    check("tasks_completed_at_done", sql`(${t.status} = 'done') = (${t.completedAt} IS NOT NULL)`),
    check("tasks_assignee_pair", sql`(${t.assigneeType} IS NULL) = (${t.assigneeId} IS NULL)`),
  ],
);

export const taskDependencies = pgTable(
  "task_dependencies",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    dependsOnTaskId: uuid("depends_on_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    source: dependencySource("source").notNull().default("manual"),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.dependsOnTaskId] }),
    index("task_dependencies_depends_on_idx").on(t.dependsOnTaskId),
    check("task_dependencies_not_self", sql`${t.taskId} <> ${t.dependsOnTaskId}`),
  ],
);

export const checklistItems = pgTable(
  "checklist_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    done: boolean("done").notNull().default(false),
    position: integer("position").notNull(),
    version,
    ...timestamps,
  },
  (t) => [index("checklist_items_task_idx").on(t.taskId, t.position)],
);

export const labels = pgTable(
  "labels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color"),
    version,
    ...timestamps,
  },
  (t) => [uniqueIndex("labels_project_name_idx").on(t.projectId, sql`lower(${t.name})`)],
);

export const taskLabels = pgTable(
  "task_labels",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    labelId: uuid("label_id")
      .notNull()
      .references(() => labels.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.labelId] }),
    index("task_labels_label_idx").on(t.labelId),
  ],
);

export const comments = pgTable(
  "comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    bodyMd: text("body_md").notNull(),
    actorType: actorType("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    /** Snapshot of the actor's display name (a token can be renamed or revoked later). */
    actorName: text("actor_name").notNull(),
    version,
    createdAt: timestamps.createdAt,
    editedAt: timestamp("edited_at", { withTimezone: true }),
  },
  (t) => [index("comments_task_idx").on(t.taskId, t.createdAt)],
);

/** Every change, with who did it and before → after (RF-15). Written by the service layer. */
export const activity = pgTable(
  "activity",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    actorType: actorType("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    actorName: text("actor_name").notNull(),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    diff: jsonb("diff").$type<Record<string, unknown>>(),
    /**
     * The suggestion this entry comes from (T3.1, RF-41): the change made by accepting it (actor
     * `system`) and João's accept or dismiss both cite it.
     */
    suggestionId: uuid("suggestion_id").references((): AnyPgColumn => suggestions.id, {
      onDelete: "set null",
    }),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    index("activity_project_created_idx").on(t.projectId, t.createdAt),
    index("activity_task_created_idx").on(t.taskId, t.createdAt),
    index("activity_suggestion_idx").on(t.suggestionId),
  ],
);

/** Agent tokens (PRD 5.4): only the SHA-256 hash is stored. */
export const agentTokens = pgTable("agent_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  last4: text("last4").notNull(),
  scope: tokenScope("scope").notNull(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamps.createdAt,
});

/**
 * API rate limit (PRD 5.6: 600 requests per minute per token): one counter per token and minute.
 * Rows older than the current window are cleaned up as new windows start.
 */
export const apiRateLimits = pgTable(
  "api_rate_limits",
  {
    tokenId: uuid("token_id")
      .notNull()
      .references(() => agentTokens.id, { onDelete: "cascade" }),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.tokenId, t.windowStart] })],
);

/** `Idempotency-Key` replay store (PRD 5.5), kept 24 h. */
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    tokenId: uuid("token_id")
      .notNull()
      .references(() => agentTokens.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code").notNull(),
    response: jsonb("response").notNull(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    primaryKey({ columns: [t.tokenId, t.key] }),
    index("idempotency_keys_created_idx").on(t.createdAt),
  ],
);

/** A repository the GitHub App can read, as stored in `github_installations.repos`. */
export type GitHubRepo = { id: number; fullName: string; private: boolean; defaultBranch?: string };

/**
 * GitHub App installations (T2.1, ADR-0003): one per account the App is installed on, with the
 * repositories it can read. Written from the `installation*` webhooks and by a sync from the API.
 */
export const githubInstallations = pgTable("github_installations", {
  id: uuid("id").primaryKey().defaultRandom(),
  installationId: bigint("installation_id", { mode: "number" }).notNull().unique(),
  accountLogin: text("account_login").notNull(),
  accountType: text("account_type").notNull(),
  /** `all` or `selected` (GitHub's `repository_selection`). */
  repositorySelection: text("repository_selection").notNull(),
  repos: jsonb("repos").$type<GitHubRepo[]>().notNull().default([]),
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  ...timestamps,
});

/**
 * Webhook deliveries already processed, by `X-GitHub-Delivery` (PRD §7: idempotent webhooks).
 * Written in the same transaction as the delivery's effects; rows older than 30 days are pruned.
 */
export const githubDeliveries = pgTable(
  "github_deliveries",
  {
    deliveryId: text("delivery_id").primaryKey(),
    event: text("event").notNull(),
    action: text("action"),
    installationId: bigint("installation_id", { mode: "number" }),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("github_deliveries_received_idx").on(t.receivedAt)],
);

/**
 * A warning a brain parser raised, as kept with an import (PRD 5.9–5.11). `file` says which file it
 * is about; absent means the plan.
 */
export type PlanImportWarning = {
  code: string;
  message: string;
  line: number;
  ref?: string;
  file?: "questions" | "decisions";
};

/**
 * Every plan import (T2.4, PRD §6): where it came from, who ran it and what it did. The newest row is
 * the project's current plan state; the counts are also in the project's history.
 */
export const planImports = pgTable(
  "plan_imports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** `github` (read by the App, on a button or a push) or `upload` (API/CLI, RF-22a). */
    source: brainSource("source").notNull(),
    /** The brain commit read; null for uploads that didn't say. */
    commitSha: text("commit_sha"),
    planPath: text("plan_path"),
    /**
     * When the plan was read from GitHub (before the import's transaction). An import whose read is
     * older than the last one's is refused as stale, so a slow or redelivered push can't put an
     * older plan back. Null for uploads.
     */
    readAt: timestamp("read_at", { withTimezone: true }),
    created: integer("created").notNull(),
    updated: integer("updated").notNull(),
    removed: integer("removed").notNull(),
    unchanged: integer("unchanged").notNull(),
    /**
     * The questions and decisions files read with the plan (T2.7), and how many entries each had.
     * Null when that file wasn't part of the import (no path set, or not uploaded).
     */
    questionsPath: text("questions_path"),
    questionCount: integer("question_count"),
    decisionsPath: text("decisions_path"),
    decisionCount: integer("decision_count"),
    warnings: jsonb("warnings").$type<PlanImportWarning[]>().notNull().default([]),
    actorType: actorType("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    actorName: text("actor_name").notNull(),
    createdAt: timestamps.createdAt,
  },
  (t) => [index("plan_imports_project_created_idx").on(t.projectId, t.createdAt)],
);

/**
 * The brain's open questions (T2.7, PRD 5.10), as of the project's last import that read them. The
 * brain owns them: each import that reads the questions file replaces the project's rows.
 */
export const questions = pgTable(
  "questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** `P12`. */
    ref: text("ref").notNull(),
    number: integer("number").notNull(),
    /** The `##` heading above the question's table. */
    groupTitle: text("group_title"),
    questionMd: text("question_md").notNull(),
    /** `Quem` as written (`J/M`). */
    who: text("who").notNull(),
    /** The words of `who`, uppercased: "Precisa de mim" is `'J' = ANY(waiting_on)`. */
    waitingOn: text("waiting_on")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    contextMd: text("context_md"),
    answerMd: text("answer_md"),
    state: questionState("state").notNull(),
    /** Order in the file. */
    position: integer("position").notNull(),
    line: integer("line").notNull(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    unique("questions_project_ref_key").on(t.projectId, t.ref),
    index("questions_project_position_idx").on(t.projectId, t.position),
    check("questions_ref_format", sql`${t.ref} ~ '^P[0-9]+$'`),
  ],
);

/** A link in a decision's ADR cell, as written (relative to the decisions file). */
export type DecisionLinkRow = { label: string; href: string };

/**
 * The brain's decisions log (T2.7, PRD 5.11), as of the project's last import that read it. Replaced
 * whole by each import that reads `decisoes.md`.
 */
export const decisions = pgTable(
  "decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Null when the date cell isn't `dd/mm/aaaa`; `dateText` keeps it as written. */
    decidedOn: date("decided_on", { mode: "string" }),
    dateText: text("date_text").notNull(),
    decisionMd: text("decision_md").notNull(),
    adrMd: text("adr_md"),
    adrLinks: jsonb("adr_links").$type<DecisionLinkRow[]>().notNull().default([]),
    /** Order in the file (the log keeps the newest on top). */
    position: integer("position").notNull(),
    line: integer("line").notNull(),
    createdAt: timestamps.createdAt,
  },
  (t) => [index("decisions_project_position_idx").on(t.projectId, t.position)],
);

/**
 * A card's links to GitHub (T2.8, PRD 5.12): a branch, PR or commit that cites it. `ref` is the
 * branch name, the PR number or the commit SHA. `state`: a PR's `open`/`closed`/`merged`, a
 * branch's `active`/`deleted`. The CI isn't stored here: it's read from `commit_checks` by
 * `head_sha`, so checks that finish before the PR exists still count.
 */
export const taskLinks = pgTable(
  "task_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    kind: linkKind("kind").notNull(),
    /** `owner/name`, as GitHub spells it. */
    repo: text("repo").notNull(),
    ref: text("ref").notNull(),
    url: text("url").notNull(),
    title: text("title"),
    state: text("state"),
    /** A PR's head commit (its branch's last commit), for its CI. */
    headSha: text("head_sha"),
    /**
     * A PR only: cited by its title or branch, so its merge moves the card. A mention only in the
     * body links the card without moving it. Once true, stays true.
     */
    movesCard: boolean("moves_card").notNull().default(false),
    /** When GitHub last changed what this row shows (`updated_at`); a late delivery older than it is skipped. */
    eventAt: timestamp("event_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique("task_links_task_kind_repo_ref_unique").on(t.taskId, t.kind, t.repo, t.ref),
    index("task_links_repo_head_idx").on(t.repo, t.headSha),
  ],
);

/**
 * The checks of a commit (T2.8): one row per check (`run:<app>:<name>`, the latest run of that
 * name, so a re-run replaces a failure) or commit status (`status:<context>`), from `check_run` and `status` webhooks. A PR's CI is the aggregate of its
 * head commit's rows (RF-29). Pruned after 30 days with the deliveries.
 */
export const commitChecks = pgTable(
  "commit_checks",
  {
    repo: text("repo").notNull(),
    sha: text("sha").notNull(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    state: ciState("state").notNull(),
    /** The check's own time (completed, else started; a status's `updated_at`): older events are skipped. */
    eventAt: timestamp("event_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.sha, t.key] }),
    index("commit_checks_updated_idx").on(t.updatedAt),
  ],
);

// Repo activity (T2.9, RF-30): what a project's app repo did lately, whether or not it cites a
// card. Filled by webhooks and by the sync (`syncRepoActivity`); pages read only these tables.
// `repo` is `owner/name` in lowercase (GitHub names are case-insensitive), so every source agrees
// on the key.

/** Commits on an app repo's default branch (`push`, sync). Pruned after 30 days. */
export const repoCommits = pgTable(
  "repo_commits",
  {
    repo: text("repo").notNull(),
    sha: text("sha").notNull(),
    /** The message's first line, cut at 200 characters. */
    message: text("message").notNull(),
    authorName: text("author_name"),
    authorLogin: text("author_login"),
    url: text("url").notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true }).notNull(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.sha] }),
    index("repo_commits_repo_committed_idx").on(t.repo, t.committedAt),
  ],
);

/**
 * An app repo's PRs (`pull_request`, sync): the open ones, plus those closed in the last 7 days.
 * The CI is read from `commit_checks` by `head_sha`, as for a card's PR.
 */
export const repoPullRequests = pgTable(
  "repo_pull_requests",
  {
    repo: text("repo").notNull(),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    url: text("url").notNull(),
    /** `open`, `closed` or `merged`. */
    state: text("state").notNull(),
    draft: boolean("draft").notNull().default(false),
    headSha: text("head_sha"),
    headRef: text("head_ref"),
    authorLogin: text("author_login"),
    openedAt: timestamp("opened_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** GitHub's `updated_at`: a late delivery older than it changes nothing. */
    eventAt: timestamp("event_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.number] }),
    index("repo_pull_requests_repo_state_idx").on(t.repo, t.state),
    check("repo_pull_requests_state", sql`${t.state} in ('open', 'closed', 'merged')`),
  ],
);

/**
 * The latest deployment of each environment of an app repo, with its latest status
 * (`deployment_status`, sync).
 */
export const repoDeployments = pgTable(
  "repo_deployments",
  {
    repo: text("repo").notNull(),
    environment: text("environment").notNull(),
    deploymentId: bigint("deployment_id", { mode: "number" }).notNull(),
    sha: text("sha").notNull(),
    ref: text("ref"),
    /** The status: `success`, `failure`, `error`, `in_progress`, `queued`, `pending`, `inactive`. */
    state: text("state").notNull(),
    description: text("description"),
    /** Where the deployment is (`environment_url`), else the status's `target_url`. */
    url: text("url"),
    logUrl: text("log_url"),
    deployedAt: timestamp("deployed_at", { withTimezone: true }).notNull(),
    /** The status's time: an older status of the same deployment changes nothing. */
    statusAt: timestamp("status_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.repo, t.environment] })],
);

/**
 * The last sync of an app repo through the GitHub API. `attempted_at` is the short cache: a sync
 * less than a few minutes after the last attempt is skipped, so the API limit can't be reached.
 */
export const repoSyncs = pgTable("repo_syncs", {
  repo: text("repo").primaryKey(),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
});

// Phase 3 (T3.1, ADR-0004, PRD 5.14): what the AI (or a rule) proposes, and what each call cost.

/**
 * One call to the model (RF-50), with its tokens and cost: every call, failed ones included, and
 * every call the monthly cap refused (`blocked_budget`, nothing sent, cost 0). The month's spend is
 * the sum of `cost_usd`. `project_id` is set when the request held one project's content, null for a
 * cross-project call; a deleted project's runs keep counting (set null).
 */
export const aiRuns = pgTable(
  "ai_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    purpose: aiPurpose("purpose").notNull(),
    model: text("model").notNull(),
    status: aiRunStatus("status").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    /** US$, from the price table (`src/server/ai/pricing.ts`) at the time of the call. */
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
    /** Why it failed: `invalid_output`, `refusal`, `truncated`, or the API error. */
    error: text("error"),
    /** The projects whose content went in the request (only `ai_enabled` ones ever do). */
    projectIds: uuid("project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    actorType: actorType("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    actorName: text("actor_name").notNull(),
    createdAt: timestamps.createdAt,
  },
  (t) => [
    index("ai_runs_created_idx").on(t.createdAt),
    check("ai_runs_cost_not_negative", sql`${t.costUsd} >= 0`),
  ],
);

/**
 * A proposal João accepts, edits and accepts, or dismisses (RF-41, PRD 5.14); never applied on its
 * own. `action` follows the kind's schema (`src/lib/schemas/suggestion.ts`). `fingerprint` (kind +
 * target + normalized action) is unique among pending and dismissed ones: a dismissed suggestion
 * never comes back and running the same source twice adds nothing, while an accepted one may be
 * proposed again later (a card reopened).
 */
export const suggestions = pgTable(
  "suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null: a note about no project in particular, or a new card for the Inbox. */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /**
     * The card it is about (update, move, criteria, split); null for new cards and notes. A deleted
     * card leaves the row (set null), so the history that cites it keeps its link.
     */
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    /** The card's version when the suggestion was made: a newer one makes accepting ask first. */
    taskVersion: integer("task_version"),
    kind: suggestionKind("kind").notNull(),
    origin: suggestionOrigin("origin").notNull(),
    rationale: text("rationale").notNull(),
    action: jsonb("action").$type<Record<string, unknown>>().notNull(),
    fingerprint: text("fingerprint").notNull(),
    state: suggestionState("state").notNull().default("pending"),
    /** The action as applied, when João edited it before accepting (`edited`). */
    appliedAction: jsonb("applied_action").$type<Record<string, unknown>>(),
    /** What accepting made, e.g. `{ tasks: ["ABC-12"] }`. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    /** The AI call that produced it; null for rules (`brain_health`). */
    aiRunId: uuid("ai_run_id").references(() => aiRuns.id, { onDelete: "set null" }),
    createdAt: timestamps.createdAt,
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("suggestions_fingerprint_open_unique")
      .on(t.fingerprint)
      .where(sql`${t.state} IN ('pending', 'dismissed')`),
    index("suggestions_state_created_idx").on(t.state, t.createdAt),
    index("suggestions_project_state_idx").on(t.projectId, t.state),
    index("suggestions_task_idx").on(t.taskId),
    check("suggestions_resolved_at", sql`(${t.state} = 'pending') = (${t.resolvedAt} IS NULL)`),
    check("suggestions_task_version", sql`${t.taskId} IS NULL OR ${t.taskVersion} IS NOT NULL`),
  ],
);

// Brain health (T3.2, PRD RF-42, RF-43, 5.15): rules, no AI, for every project with a brain or an
// app repo. The rules read only the database; what it doesn't otherwise keep is collected here.

/** An expected brain file and whether it was there. */
export type BrainFileInput = { path: string; exists: boolean };
/** An ADR's header (`src/server/brain/health/adr.ts`); never its text. */
export type AdrInput = {
  path: string;
  title: string | null;
  status: string | null;
  date: string | null;
};
/** A branch of the app repo and its last commit's time (ISO). */
export type BranchInput = { name: string; committedAt: string };

/**
 * What the health rules need beyond the plan, questions, decisions and repo activity: the brain's
 * expected files and ADR headers (from GitHub, or sent by `brain-sync` for an upload brain), and
 * the app repo's branches with their last commit. Read from GitHub outside any transaction (daily
 * job, "Rodar agora", the import button); `attempted_at` keeps those reads to one per 5 minutes.
 * The branches belong to `branches_repo` (lowercase) and are cleared when it stops being an app
 * repo (`forgetOrphanRepos`).
 */
export const brainHealthInputs = pgTable("brain_health_inputs", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  /** Null until the brain was checked. */
  files: jsonb("files").$type<BrainFileInput[]>(),
  /** Null: the ADR folder wasn't found (or wasn't read). */
  adrs: jsonb("adrs").$type<AdrInput[]>(),
  adrDir: text("adr_dir"),
  /** Where the files came from (`github` or `upload`): another source's files don't count. */
  filesSource: brainSource("files_source"),
  /**
   * The GitHub brain repo the files were read from (lowercase); null for an upload. Another repo's
   * files don't count, and they're cleared when it stops being any project's brain.
   */
  filesRepo: text("files_repo"),
  filesCheckedAt: timestamp("files_checked_at", { withTimezone: true }),
  branchesRepo: text("branches_repo"),
  defaultBranch: text("default_branch"),
  branches: jsonb("branches").$type<BranchInput[]>(),
  branchesComplete: boolean("branches_complete").notNull().default(true),
  branchesCheckedAt: timestamp("branches_checked_at", { withTimezone: true }),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The latest health run of each project (the panel's traffic lights), replaced by every run: the
 * results of every rule (`HealthRuleResult[]`, `src/lib/brain-health.ts`), when and why it ran.
 */
export const brainHealthRuns = pgTable(
  "brain_health_runs",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** `import`, `schedule` or `manual`. */
    trigger: text("trigger").notNull(),
    results: jsonb("results").$type<HealthRuleResult[]>().notNull(),
    errors: integer("errors").notNull(),
    warnings: integer("warnings").notNull(),
    /** Suggestions this run created (the others already existed, or were dismissed). */
    suggestionsCreated: integer("suggestions_created").notNull(),
    ranAt: timestamp("ran_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("brain_health_runs_trigger", sql`${t.trigger} in ('import', 'schedule', 'manual')`),
  ],
);

/** What the reviewer said about one criterion (T3.6), as stored in `pr_reviews.result`. */
export type ReviewCriterionResult = {
  /** 1-based, in the card's order: plan criteria, then checklist items. */
  criterion: number;
  text: string;
  verdict: "met" | "not_met" | "unverifiable";
  reason: string;
  evidence: Array<{ file: string; line: number | null; note: string }>;
};

export type PrReviewResult = {
  summary: string;
  criteria: ReviewCriterionResult[];
  /** The diff sent was cut (too many files or characters). */
  truncated: boolean;
  files: number;
  /** Evidence the model cited outside the diff, dropped. */
  droppedEvidence?: number;
};

/**
 * The criteria reviewer's work (T3.6, PRD RF-48): one row per card, PR and head commit, so a PR is
 * reviewed once per push that asks for it (a webhook redelivered, a second click). Queued by the
 * `pull_request` webhook (inside its delivery, which never calls GitHub or the AI) or on demand,
 * claimed by a worker (`running`, `attempts` + 1) and finished with the card's comment. A `running`
 * row older than the lease is taken again (the worker died).
 */
export const prReviews = pgTable(
  "pr_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** `owner/name`, as the card's link spells it. */
    repo: text("repo").notNull(),
    prNumber: integer("pr_number").notNull(),
    headSha: text("head_sha").notNull(),
    status: prReviewStatus("status").notNull().default("pending"),
    /** `webhook` (ready for review) or `manual` ("Revisar critérios", API, MCP). */
    trigger: text("trigger").notNull(),
    attempts: integer("attempts").notNull().default(0),
    result: jsonb("result").$type<PrReviewResult>(),
    /** Why it failed or was skipped: `head_moved`, `ai_budget_reached`, `invalid_output`… */
    error: text("error"),
    aiRunId: uuid("ai_run_id").references(() => aiRuns.id, { onDelete: "set null" }),
    commentId: uuid("comment_id").references(() => comments.id, { onDelete: "set null" }),
    /**
     * The PR comment: `off` (option off), `fork` (a stranger's fork PR: never), `posting` (saved
     * with the review, before the one post), then `posted`, `no_permission`, `no_access` or
     * `failed`; null before the review is done.
     */
    prComment: text("pr_comment"),
    prCommentUrl: text("pr_comment_url"),
    requestedByType: actorType("requested_by_type").notNull(),
    requestedById: text("requested_by_id").notNull(),
    requestedByName: text("requested_by_name").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique("pr_reviews_task_pr_head_unique").on(t.taskId, t.repo, t.prNumber, t.headSha),
    index("pr_reviews_status_idx").on(t.status, t.createdAt),
    index("pr_reviews_task_idx").on(t.taskId, t.createdAt),
  ],
);

/**
 * The weekly digest (T3.3, RF-44): one per (project, week), `project_id` null for the general one.
 * Generating again replaces the row (the unique constraint treats nulls as equal). `content` is
 * the model's validated output with citations resolved; `stalled` and `stats` come from data.
 * A project deleted takes its digests with it. See `src/server/services/digests.ts`.
 */
export const digests = pgTable(
  "digests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /** Monday of the week, in São Paulo. */
    periodStart: date("period_start", { mode: "string" }).notNull(),
    status: digestStatus("status").notNull(),
    content: jsonb("content").$type<DigestContent>(),
    stalled: jsonb("stalled").$type<StalledProject[]>().notNull().default([]),
    stats: jsonb("stats").$type<DigestStats>(),
    /** The suggestions it created (origin `digest`), as saved. */
    suggestions: jsonb("suggestions").$type<DigestSuggestion[]>().notNull().default([]),
    /** The AI calls it took, failed and refused ones included. */
    aiRunIds: uuid("ai_run_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
    error: text("error"),
    emailStatus: digestEmailStatus("email_status"),
    emailedAt: timestamp("emailed_at", { withTimezone: true }),
    /** When a run claimed the e-mail (`pending`); a claim older than 10 min belongs to a dead run. */
    emailClaimedAt: timestamp("email_claimed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    unique("digests_project_period_unique").on(t.projectId, t.periodStart).nullsNotDistinct(),
    index("digests_period_idx").on(t.periodStart),
    check("digests_period_monday", sql`extract(isodow from ${t.periodStart}) = 1`),
    check("digests_cost_not_negative", sql`${t.costUsd} >= 0`),
  ],
);
