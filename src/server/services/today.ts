import { and, asc, eq, isNull, lte, ne, or, sql } from "drizzle-orm";

import { todayISO } from "@/lib/dates";
import type { TaskPriority, TaskStatus } from "@/lib/domain";
import { projects, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { formatTaskRef } from "./tasks";

/** Why a card is on Hoje (PRD RF-12). A card can have several. */
export type TodayReason = "in_progress" | "blocked" | "overdue" | "due_soon" | "inbox";

export type TodayItem = {
  id: string;
  ref: string;
  /** The card's page in the app (a path; API and MCP clients cite `ref`). */
  href: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  blocked: boolean;
  blockedReason: string | null;
  reasons: TodayReason[];
};

export type TodayCounts = Record<TodayReason, number>;

export type TodayGroup = {
  /** `null` = the Inbox. */
  project: {
    id: string;
    key: string;
    name: string;
    icon: string | null;
    color: string | null;
  } | null;
  items: TodayItem[];
  counts: TodayCounts;
};

export type Today = {
  /** `YYYY-MM-DD` in America/Sao_Paulo: what "today" meant for this answer. */
  today: string;
  groups: TodayGroup[];
  counts: TodayCounts;
};

/** Cards due up to this many days from today count as "due soon" (RF-12). */
export const DUE_SOON_DAYS = 3;

const PRIORITY_ORDER: Record<TaskPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
};

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const byName = new Intl.Collator("pt-BR", { sensitivity: "base" }).compare;

const emptyCounts = (): TodayCounts => ({
  in_progress: 0,
  blocked: 0,
  overdue: 0,
  due_soon: 0,
  inbox: 0,
});

/**
 * Hoje (RF-12): across every non-archived project, the cards in progress, blocked, overdue or due
 * within 3 days (not done, not archived), plus the Inbox; grouped by project, with counts. The
 * same answer for the screen, the API and MCP (T1.10, T1.11). "Today" is the date in
 * America/Sao_Paulo at `now`.
 */
export async function getToday(svc: ServiceContext, options: { now?: Date } = {}): Promise<Today> {
  const today = todayISO(options.now ?? new Date());
  const soon = addDays(today, DUE_SOON_DAYS);

  const rows = await svc.db
    .select({
      id: tasks.id,
      number: tasks.number,
      inboxNumber: tasks.inboxNumber,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      dueDate: tasks.dueDate,
      blocked: tasks.blocked,
      blockedReason: tasks.blockedReason,
      projectId: projects.id,
      projectKey: projects.key,
      projectName: projects.name,
      projectIcon: projects.icon,
      projectColor: projects.color,
    })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        isNull(tasks.archivedAt),
        or(
          isNull(tasks.projectId),
          and(
            isNull(projects.archivedAt),
            ne(tasks.status, "done"),
            or(
              eq(tasks.status, "in_progress"),
              eq(tasks.blocked, true),
              lte(tasks.dueDate, sql`${soon}::date`),
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(projects.key));

  const groups = new Map<string, TodayGroup>();
  const totals = emptyCounts();
  for (const row of rows) {
    const reasons: TodayReason[] = [];
    if (row.projectId === null) reasons.push("inbox");
    if (row.status === "in_progress") reasons.push("in_progress");
    if (row.blocked) reasons.push("blocked");
    if (row.dueDate && row.status !== "done") {
      if (row.dueDate < today) reasons.push("overdue");
      else if (row.dueDate <= soon) reasons.push("due_soon");
    }

    const key = row.projectId ?? "inbox";
    let group = groups.get(key);
    if (!group) {
      group = {
        project: row.projectId
          ? {
              id: row.projectId,
              key: row.projectKey!,
              name: row.projectName!,
              icon: row.projectIcon,
              color: row.projectColor,
            }
          : null,
        items: [],
        counts: emptyCounts(),
      };
      groups.set(key, group);
    }
    group.items.push({
      id: row.id,
      ref: formatTaskRef(row, row.projectKey),
      href: row.projectKey
        ? `/projects/${row.projectKey}/tasks/${row.number}`
        : `/inbox/${row.inboxNumber}`,
      title: row.title,
      status: row.status,
      priority: row.priority,
      dueDate: row.dueDate,
      blocked: row.blocked,
      blockedReason: row.blockedReason,
      reasons,
    });
    for (const reason of reasons) {
      group.counts[reason]++;
      totals[reason]++;
    }
  }

  // Inside a project: overdue first, then by due date, then priority, then number. The Inbox
  // keeps its own order (oldest first, as on /inbox).
  const urgency = (item: TodayItem) => (item.reasons.includes("overdue") ? 0 : 1);
  for (const group of groups.values()) {
    if (group.project === null) {
      group.items.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
      continue;
    }
    group.items.sort(
      (a, b) =>
        urgency(a) - urgency(b) ||
        (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") ||
        PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
        a.ref.localeCompare(b.ref, undefined, { numeric: true }),
    );
  }

  // The Inbox first (it asks for a decision), then the projects by name, in Portuguese order
  // whatever the database's collation (production and local may differ).
  const ordered = [...groups.values()].sort((a, b) =>
    a.project === null
      ? -1
      : b.project === null
        ? 1
        : byName(a.project.name, b.project.name) || a.project.key.localeCompare(b.project.key),
  );
  return { today, groups: ordered, counts: totals };
}
