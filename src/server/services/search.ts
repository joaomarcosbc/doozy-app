import { and, asc, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";

import type { TaskPriority, TaskStatus } from "@/lib/domain";
import { MATCH_END, MATCH_START, searchInput, type SearchInput } from "@/lib/schemas/search";
import { labels, projects, taskLabels, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { findProject } from "./projects";
import { findTask, formatTaskRef, parseTaskRef } from "./tasks";
import { parseInput } from "./validation";

export type SearchResult = {
  id: string;
  ref: string;
  /** The card's page in the app (a path; API and MCP clients cite `ref`). */
  href: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  project: { key: string; name: string } | null;
  archived: boolean;
  labels: string[];
  /** A bit of the description or of a comment around the match, matches between ⟦ and ⟧. */
  snippet: string | null;
  /** Found by its `KEY-N`/`INBOX-N` rather than by text. */
  exact: boolean;
};

const HEADLINE = `StartSel=${MATCH_START}, StopSel=${MATCH_END}, MaxFragments=1, MaxWords=18, MinWords=6`;

/**
 * Words → a tsquery in `doozy_pt` (Portuguese, accents ignored): all words must match, the last
 * one as a prefix, so results come while typing. Only letters and digits get through, so the
 * query can't be malformed.
 */
function toTsQuery(q: string): string | null {
  const words = q
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 8);
  if (words.length === 0) return null;
  return words.map((w, i) => (i === words.length - 1 ? `${w}:*` : w)).join(" & ");
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const SEARCH_VECTOR = sql`"tasks"."search_vector"`;

/**
 * The text condition for `q`: full text over title, description and comments, or the title as a
 * substring (accents and case ignored) — a safety net for words the stemmer splits differently
 * and for stopwords. A `q` with no words at all ("%", "--") matches by title substring only.
 */
function textQuery(q: string, tsquery: string | null = toTsQuery(q)) {
  const query = tsquery ? sql`to_tsquery('doozy_pt', ${tsquery})` : null;
  const titleLike = q
    ? sql`unaccent(lower(${tasks.title})) like unaccent(lower(${`%${likeEscape(q)}%`}))`
    : null;
  if (!query) return { query, match: titleLike };
  const commentMatch = sql`exists (select 1 from comments c where c.task_id = ${tasks.id} and c.search_vector @@ ${query})`;
  return { query, match: sql`(${SEARCH_VECTOR} @@ ${query} or ${commentMatch} or ${titleLike})` };
}

/** Cards matching `q` the way search does (for filtered lists, e.g. the API's `tasks?q=`). */
export function taskTextMatch(q: string): SQL | null {
  return q.trim() ? textQuery(q.trim()).match : null;
}

/**
 * Global search (RF-13): Portuguese full text over title, description and comments ("migracao"
 * finds "Migração"), plus the exact card for a `KEY-N`/`INBOX-N` (any case, old keys too).
 * Filters: project, status, priority, label, archived. Archived cards stay findable (RF-10).
 */
export async function searchTasks(
  svc: ServiceContext,
  input: SearchInput = {},
): Promise<SearchResult[]> {
  const data = parseInput(searchInput, input);
  const db = svc.db;

  const filters: SQL[] = [];
  if (data.project) {
    const project = await findProject(db, data.project);
    if (!project) return [];
    filters.push(eq(tasks.projectId, project.id));
  }
  if (data.status) filters.push(eq(tasks.status, data.status));
  if (data.priority) filters.push(eq(tasks.priority, data.priority));
  if (data.label) {
    filters.push(
      sql`exists (select 1 from ${taskLabels} join ${labels} on ${labels.id} = ${taskLabels.labelId}
        where ${taskLabels.taskId} = ${tasks.id} and lower(${labels.name}) = lower(${data.label}))`,
    );
  }
  if (data.archived === "exclude") filters.push(isNull(tasks.archivedAt));
  if (data.archived === "only") filters.push(isNotNull(tasks.archivedAt));

  // `ABC-42`, `inbox-7`: that card first, if it passes the filters.
  let exact: Awaited<ReturnType<typeof findTask>>;
  if (parseTaskRef(data.q)?.kind !== "id" && parseTaskRef(data.q)) {
    exact = await findTask(db, data.q);
  }

  const tsquery = toTsQuery(data.q);
  if (!data.q && filters.length === 0) return [];

  const { query, match: textMatch } = textQuery(data.q, tsquery);
  const vector = SEARCH_VECTOR;

  const where = and(
    ...filters,
    textMatch ?? undefined,
    exact ? sql`${tasks.id} <> ${exact.id}` : undefined,
  );
  const rank = query ? sql<number>`ts_rank(${vector}, ${query})` : sql<number>`0::real`; // not `0`: ORDER BY reads a bare number as a column position

  const rows = await db
    .select({
      id: tasks.id,
      number: tasks.number,
      inboxNumber: tasks.inboxNumber,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      archivedAt: tasks.archivedAt,
      projectKey: projects.key,
      projectName: projects.name,
      rank,
      snippet: query
        ? sql<string | null>`case
            when to_tsvector('doozy_pt', ${tasks.descriptionMd}) @@ ${query}
              then ts_headline('doozy_pt', ${tasks.descriptionMd}, ${query}, ${HEADLINE})
            else (select ts_headline('doozy_pt', c.body_md, ${query}, ${HEADLINE}) from comments c
                   where c.task_id = ${tasks.id} and c.search_vector @@ ${query}
                   order by c.created_at desc limit 1)
          end`
        : sql<null>`null`,
    })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(where)
    .orderBy(desc(rank), desc(tasks.updatedAt), asc(tasks.id))
    .limit(data.limit);

  type Row = (typeof rows)[number];
  const all: Array<Row & { exact: boolean }> = rows.map((r) => ({ ...r, exact: false }));
  if (exact) {
    const [row] = await db
      .select({
        id: tasks.id,
        number: tasks.number,
        inboxNumber: tasks.inboxNumber,
        title: tasks.title,
        status: tasks.status,
        priority: tasks.priority,
        archivedAt: tasks.archivedAt,
        projectKey: projects.key,
        projectName: projects.name,
        rank: sql<number>`1`,
        snippet: sql<null>`null`,
      })
      .from(tasks)
      .leftJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, exact.id), ...filters));
    if (row) {
      all.unshift({ ...row, exact: true });
      if (all.length > data.limit) all.pop();
    }
  }
  if (all.length === 0) return [];

  const labelRows = await db
    .select({ taskId: taskLabels.taskId, name: labels.name })
    .from(taskLabels)
    .innerJoin(labels, eq(labels.id, taskLabels.labelId))
    .where(
      inArray(
        taskLabels.taskId,
        all.map((r) => r.id),
      ),
    )
    .orderBy(asc(labels.name));

  return all.map((r) => ({
    id: r.id,
    ref: formatTaskRef(r, r.projectKey),
    href: r.projectKey ? `/projects/${r.projectKey}/tasks/${r.number}` : `/inbox/${r.inboxNumber}`,
    title: r.title,
    status: r.status,
    priority: r.priority,
    project: r.projectKey ? { key: r.projectKey, name: r.projectName! } : null,
    archived: r.archivedAt !== null,
    labels: labelRows.filter((l) => l.taskId === r.id).map((l) => l.name),
    snippet: r.snippet,
    exact: r.exact,
  }));
}
