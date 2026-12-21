import "server-only";

import { notFound, redirect } from "next/navigation";

import { userServiceContext } from "@/server/auth/service-context";
import { DomainError } from "@/server/services/errors";
import { getProject } from "@/server/services/projects";

/**
 * The project behind a `/projects/[key]` URL. An old key or a lowercase one redirects to the
 * current key (PRD 5.3: old keys keep resolving, the URL shows the current one).
 */
export async function loadProject(key: string, subpath = "") {
  const svc = await userServiceContext();
  try {
    const project = await getProject(svc, decodeURIComponent(key));
    if (project.key !== key) redirect(`/projects/${project.key}${subpath}`);
    return { svc, project };
  } catch (error) {
    if (error instanceof DomainError && error.code === "not_found") notFound();
    throw error;
  }
}
