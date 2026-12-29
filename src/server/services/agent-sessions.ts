import { and, asc, desc, eq, inArray, type SQL } from "drizzle-orm";

import type { TaskStatus } from "@/lib/domain";
import { activity, comments, prReviews, projects, taskLinks, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { notFound } from "./errors";
import { findProject } from "./projects";
import { findTask, formatTaskRef } from "./tasks";

/**
 * Agent sessions (T3.6, PRD RF-49): what each agent did on each card, from claim to merge. Read
 * from the database only (activity, comments, task links, reviews): nothing is stored for it.
 *
 * A session is one agent on one card, starting at its first `claim_task` there (`task.claimed`).
 * Its events: the agent's claims and comments on the card from then on, the card's PRs (cited by
 * title or branch, or linked by hand; GitHub doesn't say who opened them, so a PR goes to the
 * session that was running when Doozy linked it), their merge or close, criteria reviews, and the
 * card reaching done. Durations: claim → first PR, first PR → merge, and claim → merge (or done).
 */

export type SessionEventKind =
  "claim" | "comment" | "pr_opened" | "pr_merged" | "pr_closed" | "review" | "done";

export type SessionEvent = {
  kind: SessionEventKind;
  at: Date;
  /** Comment text, PR title, review summary. */
  text: string | null;
  url: string | null;
};

export type SessionPullRequest = {
  repo: string;
  number: string;
  url: string;
  title: string | null;
  state: string | null;
  openedAt: Date;
  mergedAt: Date | null;
};

export type AgentSession = {
  task: { id: string; ref: string; title: string; href: string; status: TaskStatus };
  agent: { id: string; name: string };
  startedAt: Date;
  /** Merge of the first merged PR, or the card's done; null while it goes on. */
  endedAt: Date | null;
  events: SessionEvent[];
  pullRequests: SessionPullRequest[];
  durations: {
    /** Claim → the first PR. */
    toPullRequest: number | null;
    /** The first PR → its merge. */
    toMerge: number | null;
    /** Claim → merge, or claim → done when there's no merged PR. */
    total: number | null;
  };
};

export type SessionsQuery = {
  /** A project (key, old key or id). */
  project?: string;
  /** One card (KEY-N or id). */
  task?: string;
  /** An agent token's name, as the history shows it. */
  agent?: string;
};

export type AgentSessions = {
  sessions: AgentSession[];
  /** Every agent with a session in the scope (before the agent filter), by name. */
  agents: string[];
};

/** Sessions shown at most, newest first. */
const MAX_SESSIONS = 100;
const COMMENT_CLIP = 280;

const clip = (text: string) =>
  text.length <= COMMENT_CLIP ? text : `${text.slice(0, COMMENT_CLIP - 1)}…`;

export async function listAgentSessions(
  svc: ServiceContext,
  query: SessionsQuery,
): Promise<AgentSessions> {
  const db = svc.db;
  let scope: SQL;
  if (query.task) {
    const task = await findTask(db, query.task);
    if (!task) throw notFound("task", query.task);
    scope = eq(activity.taskId, task.id);
  } else if (query.project) {
    const project = await findProject(db, query.project);
    if (!project) throw notFound("project", query.project);
    // By `activity.project_id`, which is indexed (`activity_project_created_idx`): the project the
    // card was in when it was claimed.
    scope = eq(activity.projectId, project.id);
  } else {
    throw new Error("listAgentSessions needs a project or a card");
  }

  const claims = await db
    .select({
      at: activity.createdAt,
      actorId: activity.actorId,
      actorName: activity.actorName,
      task: tasks,
      projectKey: projects.key,
    })
    .from(activity)
    .innerJoin(tasks, eq(tasks.id, activity.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(scope, eq(activity.action, "task.claimed"), eq(activity.actorType, "agent")))
    .orderBy(asc(activity.createdAt), asc(activity.id));

  type Draft = AgentSession & { claims: Date[] };
  const byKey = new Map<string, Draft>();
  for (const c of claims) {
    const key = `${c.task.id}|${c.actorId}`;
    const found = byKey.get(key);
    if (found) {
      found.claims.push(c.at);
      found.agent.name = c.actorName; // the newest name, if the token was renamed
      continue;
    }
    byKey.set(key, {
      task: {
        id: c.task.id,
        ref: formatTaskRef(c.task, c.projectKey),
        title: c.task.title,
        href: `/projects/${c.projectKey}/tasks/${c.task.number}`,
        status: c.task.status,
      },
      agent: { id: c.actorId, name: c.actorName },
      startedAt: c.at,
      endedAt: null,
      events: [],
      pullRequests: [],
      durations: { toPullRequest: null, toMerge: null, total: null },
      claims: [c.at],
    });
  }
  const agents = [...new Set([...byKey.values()].map((s) => s.agent.name))].sort((a, b) =>
    a.localeCompare(b, "pt-BR"),
  );
  // PRs, reviews and the card's done go to the session running then among every agent's on the
  // card; the agent filter applies after, so filtering doesn't hand another agent's PR to this one.
  const all = [...byKey.values()];
  const drafts = all
    .filter((s) => !query.agent || s.agent.name === query.agent)
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
    .slice(0, MAX_SESSIONS);
  if (drafts.length === 0) return { sessions: [], agents };

  const taskIds = [...new Set(drafts.map((s) => s.task.id))];
  const sessionsOf = (taskId: string) =>
    all.filter((s) => s.task.id === taskId).sort((a, b) => +a.startedAt - +b.startedAt);
  /** The session of this card running at `at`: the last one started by then, else the first. */
  const runningAt = (taskId: string, at: Date) => {
    const list = sessionsOf(taskId);
    return list.filter((s) => s.startedAt <= at).at(-1) ?? list[0];
  };

  const [commentRows, linkRows, reviewRows, taskRows] = [
    await db
      .select({
        taskId: comments.taskId,
        actorId: comments.actorId,
        body: comments.bodyMd,
        at: comments.createdAt,
      })
      .from(comments)
      .where(and(inArray(comments.taskId, taskIds), eq(comments.actorType, "agent")))
      .orderBy(asc(comments.createdAt)),
    await db
      .select()
      .from(taskLinks)
      .where(
        and(
          inArray(taskLinks.taskId, taskIds),
          eq(taskLinks.kind, "pr"),
          eq(taskLinks.movesCard, true),
        ),
      )
      .orderBy(asc(taskLinks.createdAt)),
    await db
      .select()
      .from(prReviews)
      .where(and(inArray(prReviews.taskId, taskIds), eq(prReviews.status, "done")))
      .orderBy(desc(prReviews.finishedAt)),
    await db
      .select({ id: tasks.id, completedAt: tasks.completedAt })
      .from(tasks)
      .where(inArray(tasks.id, taskIds)),
  ];

  for (const s of drafts) {
    for (const at of s.claims) s.events.push({ kind: "claim", at, text: null, url: null });
  }
  for (const c of commentRows) {
    const s = drafts.find(
      (d) => d.task.id === c.taskId && d.agent.id === c.actorId && c.at >= d.startedAt,
    );
    if (s) s.events.push({ kind: "comment", at: c.at, text: clip(c.body.trim()), url: null });
  }
  for (const l of linkRows) {
    const s = runningAt(l.taskId, l.createdAt);
    if (!s) continue;
    const closedAt =
      l.state === "merged" || l.state === "closed" ? (l.eventAt ?? l.updatedAt) : null;
    s.pullRequests.push({
      repo: l.repo,
      number: l.ref,
      url: l.url,
      title: l.title,
      state: l.state,
      openedAt: l.createdAt,
      mergedAt: l.state === "merged" ? closedAt : null,
    });
    const label = l.title ? `#${l.ref} ${l.title}` : `#${l.ref}`;
    s.events.push({ kind: "pr_opened", at: l.createdAt, text: label, url: l.url });
    if (closedAt) {
      s.events.push({
        kind: l.state === "merged" ? "pr_merged" : "pr_closed",
        at: closedAt,
        text: label,
        url: l.url,
      });
    }
  }
  for (const r of reviewRows) {
    if (!r.finishedAt) continue;
    const s = runningAt(r.taskId, r.finishedAt);
    if (!s) continue;
    const met = r.result?.criteria.filter((c) => c.verdict === "met").length ?? 0;
    s.events.push({
      kind: "review",
      at: r.finishedAt,
      text: `PR #${r.prNumber}: ${met} de ${r.result?.criteria.length ?? 0} critérios atendidos`,
      url: null,
    });
  }
  const completed = new Map(taskRows.map((t) => [t.id, t.completedAt]));

  const sessions = drafts.map((draft): AgentSession => {
    const s: Omit<Draft, "claims"> & { claims?: Date[] } = { ...draft };
    delete s.claims;
    const done = completed.get(s.task.id) ?? null;
    // The card's done belongs to its latest session.
    if (done && sessionsOf(s.task.id).at(-1) === draft && done >= s.startedAt) {
      s.events.push({ kind: "done", at: done, text: null, url: null });
    }
    s.events.sort((a, b) => +a.at - +b.at);
    const firstPr = s.pullRequests.reduce<Date | null>(
      (min, p) => (!min || p.openedAt < min ? p.openedAt : min),
      null,
    );
    const merged = s.pullRequests
      .map((p) => p.mergedAt)
      .filter((d): d is Date => d !== null)
      .sort((a, b) => +a - +b)[0];
    const doneEvent = s.events.find((e) => e.kind === "done")?.at ?? null;
    const endedAt = merged ?? doneEvent;
    const span = (from: Date | null, to: Date | null) =>
      from && to ? Math.max(0, +to - +from) : null;
    return {
      ...s,
      endedAt,
      durations: {
        toPullRequest: span(s.startedAt, firstPr),
        toMerge: span(firstPr, merged ?? null),
        total: span(s.startedAt, endedAt),
      },
    };
  });
  return { sessions, agents };
}
