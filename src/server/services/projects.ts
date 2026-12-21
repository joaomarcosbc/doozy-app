import { asc, eq } from "drizzle-orm";

import { DEFAULT_COLUMNS } from "@/lib/domain";
import {
  createProjectInput,
  updateProjectInput,
  type CreateProjectInput,
  type UpdateProjectInput,
} from "@/lib/schemas/project";
import type { DbOrTx } from "@/server/db/client";
import { isUniqueViolation } from "@/server/db/errors";
import { columns, projectKeyAliases, projects } from "@/server/db/schema";

import { withTransaction, type ServiceContext } from "./context";
import { diffFields } from "./diff";
import { conflict, notFound } from "./errors";
import { parseInput } from "./validation";
import { updateVersioned } from "./versioning";

// T0.4: the minimum to prove the service pattern. T1.1 adds list, archive and key rename.

export type Project = typeof projects.$inferSelect;
export type Column = typeof columns.$inferSelect;
export type ProjectWithColumns = Project & { columns: Column[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EDITABLE = ["name", "color", "icon", "description"] as const;
/** The constraints that mean "this key is taken" (current key, or any project's old key). */
const KEY_CONSTRAINTS = ["projects_key_unique", "project_key_aliases_pkey"];

/** Resolves a project by id, current key or any old key (PRD 5.3). */
async function findProject(db: DbOrTx, ref: string): Promise<Project | undefined> {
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

/** Edits name, color, icon and description. `expectedVersion` comes from `If-Match` (PRD 5.5). */
export async function updateProject(
  svc: ServiceContext,
  ref: string,
  input: UpdateProjectInput,
  options: { expectedVersion?: number } = {},
): Promise<Project> {
  const patch = parseInput(updateProjectInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const found = await findProject(tx, ref);
    if (!found) throw notFound("project", ref);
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
}
