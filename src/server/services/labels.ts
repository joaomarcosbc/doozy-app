import { asc, eq } from "drizzle-orm";

import { labels, projects } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { notFound } from "./errors";
import { findProject } from "./projects";

export type LabelWithProject = {
  id: string;
  projectId: string;
  projectKey: string;
  name: string;
  color: string | null;
};

/** Labels (API `GET /labels`): one project's, or every project's, by project key and name. */
export async function listAllLabels(
  svc: ServiceContext,
  options: { project?: string } = {},
): Promise<LabelWithProject[]> {
  let projectId: string | undefined;
  if (options.project) {
    const project = await findProject(svc.db, options.project);
    if (!project) throw notFound("project", options.project);
    projectId = project.id;
  }
  const rows = await svc.db
    .select({
      id: labels.id,
      projectId: labels.projectId,
      projectKey: projects.key,
      name: labels.name,
      color: labels.color,
    })
    .from(labels)
    .innerJoin(projects, eq(projects.id, labels.projectId))
    .where(projectId ? eq(labels.projectId, projectId) : undefined)
    .orderBy(asc(projects.key), asc(labels.name));
  return rows;
}
