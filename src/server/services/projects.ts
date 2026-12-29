import { and, asc, count, eq, inArray, isNotNull, isNull, max } from "drizzle-orm";
import { z } from "zod";

import { DEFAULT_COLUMNS, TASK_STATUSES, type TaskStatus } from "@/lib/domain";
import {
  createProjectInput,
  listProjectsInput,
  updateProjectInput,
  type CreateProjectInput,
  type ListProjectsInput,
  type UpdateProjectInput,
} from "@/lib/schemas/project";
import type { DbOrTx } from "@/server/db/client";
import { isUniqueViolation } from "@/server/db/errors";
import { activity, columns, projectKeyAliases, projects, tasks } from "@/server/db/schema";

import { requireUserActor } from "./access";
import { withTransaction, type ServiceContext } from "./context";
import { diffFields } from "./diff";
import { conflict, notFound } from "./errors";
import { parseInput } from "./validation";
import { updateVersioned } from "./versioning";

export type Project = typeof projects.$inferSelect;
export type Column = typeof columns.$inferSelect;
export type ProjectWithColumns = Project & { columns: Column[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EDITABLE = ["key", "name", "color", "icon", "description"] as const;
/** The constraints that mean "this key is taken" (current key, or any project's old key). */
const KEY_CONSTRAINTS = ["projects_key_unique", "project_key_aliases_pkey"];

/** Resolves a project by id, current key or any old key (PRD 5.3). */
export async function findProject(db: DbOrTx, ref: string): Promise<Project | undefined> {
  if (UUID.test(ref)) {
    const [row] = await db.select().from(projects).where(eq(projects.id, ref));
    return row;
  }
  const [row] = await db
    .select({ project: projects })
    .from(projectKeyAliases)
    .innerJoin(projects, eq(projects.id, projectKeyAliases.projectId))
    .where(eq(projectKeyAliases.key, ref.toUpperCase()));
  return row?.project;
}

/** Creates a project with the default board (RF-01, RF-03). */
export async function createProject(
  svc: ServiceContext,
  input: CreateProjectInput,
): Promise<ProjectWithColumns> {
  const data = parseInput(createProjectInput, input);
  try {
    return await withTransaction(svc, async ({ tx, record }) => {
      const [project] = await tx.insert(projects).values(data).returning();
      // The alias table holds every key ever used, so its primary key also refuses another
      // project's old key.
      await tx.insert(projectKeyAliases).values({ key: project.key, projectId: project.id });
      const cols = await tx
        .insert(columns)
        .values(DEFAULT_COLUMNS.map((c, i) => ({ ...c, projectId: project.id, position: i })))
        .returning();
      await record({
        action: "project.created",
        entityType: "project",
        entityId: project.id,
        projectId: project.id,
        diff: { key: project.key, name: project.name },
      });
      return { ...project, columns: cols };
    });
  } catch (error) {
    if (KEY_CONSTRAINTS.some((c) => isUniqueViolation(error, c))) {
      throw conflict(`Project key already in use: ${data.key}`, { field: "key", key: data.key });
    }
    throw error;
  }
}

export async function getProject(svc: ServiceContext, ref: string): Promise<ProjectWithColumns> {
  const project = await findProject(svc.db, ref);
  if (!project) throw notFound("project", ref);
  const cols = await svc.db
    .select()
    .from(columns)
    .where(eq(columns.projectId, project.id))
    .orderBy(asc(columns.position));
  return { ...project, columns: cols };
}

/**
 * Edits key, name, color, icon and description. `expectedVersion` comes from `If-Match` (PRD 5.5).
 * A new key is added to the aliases, so every old key keeps resolving (PRD 5.3); going back to one
 * of the project's own old keys is allowed, another project's (current or old) is a conflict.
 */
export async function updateProject(
  svc: ServiceContext,
  ref: string,
  input: UpdateProjectInput,
  options: { expectedVersion?: number } = {},
): Promise<Project> {
  const patch = parseInput(updateProjectInput, input);
  try {
    return await withTransaction(svc, async ({ tx, record }) => {
      const found = await findProject(tx, ref);
      if (!found) throw notFound("project", ref);
      if (patch.key && patch.key !== found.key) {
        const [owner] = await tx
          .select({ projectId: projectKeyAliases.projectId })
          .from(projectKeyAliases)
          .where(eq(projectKeyAliases.key, patch.key));
        if (owner && owner.projectId !== found.id) throw keyTaken(patch.key);
        if (!owner) {
          await tx.insert(projectKeyAliases).values({ key: patch.key, projectId: found.id });
        }
      }
      const { before, after, changed } = await updateVersioned(tx, projects, found.id, patch, {
        entity: "project",
        expectedVersion: options.expectedVersion,
      });
      const changes = diffFields(before, after, EDITABLE);
      if (changed && Object.keys(changes).length > 0) {
        await record({
          action: "project.updated",
          entityType: "project",
          entityId: after.id,
          projectId: after.id,
          diff: changes,
        });
      }
      return after;
    });
  } catch (error) {
    if (patch.key && KEY_CONSTRAINTS.some((c) => isUniqueViolation(error, c))) {
      throw keyTaken(patch.key);
    }
    throw error;
  }
}

function keyTaken(key: string) {
  return conflict(`Project key already in use: ${key}`, { field: "key", key });
}

/** Archived projects leave the lists but stay reachable by URL and API (RF-01). */
export async function archiveProject(
  svc: ServiceContext,
  ref: string,
  options: { expectedVersion?: number } = {},
): Promise<Project> {
  return setArchived(svc, ref, true, options);
}

export async function unarchiveProject(
  svc: ServiceContext,
  ref: string,
  options: { expectedVersion?: number } = {},
): Promise<Project> {
  return setArchived(svc, ref, false, options);
}

/**
 * "Permitir análise por IA externa" (RF-40, ADR-0004): off by default; only João's session turns it
 * on or off, never a token. While off, nothing of the project goes to the AI (`assembleAiContext`).
 */
export async function setProjectAiEnabled(
  svc: ServiceContext,
  ref: string,
  enabled: boolean,
  options: { expectedVersion?: number } = {},
): Promise<Project> {
  requireUserActor(svc);
  const value = z.boolean().parse(enabled);
  return withTransaction(svc, async ({ tx, record }) => {
    const found = await findProject(tx, ref);
    if (!found) throw notFound("project", ref);
    const { before, after, changed } = await updateVersioned(
      tx,
      projects,
      found.id,
      { aiEnabled: value },
      { entity: "project", expectedVersion: options.expectedVersion },
    );
    if (changed) {
      await record({
        action: "project.updated",
        entityType: "project",
        entityId: after.id,
        projectId: after.id,
        diff: { aiEnabled: { from: before.aiEnabled, to: after.aiEnabled } },
      });
    }
    return after;
  });
}

/**
 * The criteria reviewer's "comentar também no PR" (T3.6, RF-48): off by default; only João's
 * session changes it. Needs the App's Pull requests write permission (docs/github-app.md); without
 * it, reviews still go to the card, with a note.
 */
export async function setProjectReviewCommentOnPr(
  svc: ServiceContext,
  ref: string,
  enabled: boolean,
  options: { expectedVersion?: number } = {},
): Promise<Project> {
  requireUserActor(svc);
  const value = z.boolean().parse(enabled);
  return withTransaction(svc, async ({ tx, record }) => {
    const found = await findProject(tx, ref);
    if (!found) throw notFound("project", ref);
    const { before, after, changed } = await updateVersioned(
      tx,
      projects,
      found.id,
      { reviewCommentOnPr: value },
      { entity: "project", expectedVersion: options.expectedVersion },
    );
    if (changed) {
      await record({
        action: "project.updated",
        entityType: "project",
        entityId: after.id,
        projectId: after.id,
        diff: {
          reviewCommentOnPr: { from: before.reviewCommentOnPr, to: after.reviewCommentOnPr },
        },
      });
    }
    return after;
  });
}

async function setArchived(
  svc: ServiceContext,
  ref: string,
  archived: boolean,
  options: { expectedVersion?: number },
): Promise<Project> {
  return withTransaction(svc, async ({ tx, record }) => {
    const found = await findProject(tx, ref);
    if (!found) throw notFound("project", ref);
    // Already in the requested state: nothing to write (a repeated request is a no-op).
    if ((found.archivedAt !== null) === archived) {
      const { after } = await updateVersioned(
        tx,
        projects,
        found.id,
        {},
        {
          entity: "project",
          expectedVersion: options.expectedVersion,
        },
      );
      return after;
    }
    const { after } = await updateVersioned(
      tx,
      projects,
      found.id,
      { archivedAt: archived ? new Date() : null },
      { entity: "project", expectedVersion: options.expectedVersion },
    );
    await record({
      action: archived ? "project.archived" : "project.unarchived",
      entityType: "project",
      entityId: after.id,
      projectId: after.id,
      diff: { archived: { from: !archived, to: archived } },
    });
    return after;
  });
}

export type ProjectSummary = Project & {
  /** Non-archived tasks per status. */
  counts: Record<TaskStatus, number>;
  lastActivityAt: Date | null;
};

/** Projects with task counts per status and last activity (RF-02). Active by default. */
export async function listProjects(
  svc: ServiceContext,
  input?: ListProjectsInput,
): Promise<ProjectSummary[]> {
  const { archived } = parseInput(listProjectsInput, input);
  const rows = await svc.db
    .select()
    .from(projects)
    .where(archived ? isNotNull(projects.archivedAt) : isNull(projects.archivedAt))
    .orderBy(asc(projects.name), asc(projects.key));
  if (rows.length === 0) return [];
  const ids = rows.map((p) => p.id);

  const [statusCounts, lastActivity] = await Promise.all([
    svc.db
      .select({ projectId: tasks.projectId, status: tasks.status, n: count() })
      .from(tasks)
      .where(and(inArray(tasks.projectId, ids), isNull(tasks.archivedAt)))
      .groupBy(tasks.projectId, tasks.status),
    svc.db
      .select({ projectId: activity.projectId, at: max(activity.createdAt) })
      .from(activity)
      .where(inArray(activity.projectId, ids))
      .groupBy(activity.projectId),
  ]);

  // By name in Portuguese order, whatever the database's collation (production and local differ).
  const byName = new Intl.Collator("pt-BR", { sensitivity: "base" }).compare;
  rows.sort((a, b) => byName(a.name, b.name) || a.key.localeCompare(b.key));
  return rows.map((project) => {
    const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<
      TaskStatus,
      number
    >;
    for (const row of statusCounts) if (row.projectId === project.id) counts[row.status] = row.n;
    const last = lastActivity.find((a) => a.projectId === project.id)?.at ?? null;
    return { ...project, counts, lastActivityAt: last };
  });
}
