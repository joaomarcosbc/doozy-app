import "server-only";

import { notFound, redirect } from "next/navigation";

import { userServiceContext } from "@/server/auth/service-context";
import { DomainError } from "@/server/services/errors";
import { getBoard } from "@/server/services/board";
import type { ServiceContext } from "@/server/services/context";
import { getProject } from "@/server/services/projects";

/**
 * The project behind a `/projects/[key]` URL. An old key or a lowercase one redirects to the
 * current key (PRD 5.3: old keys keep resolving, the URL shows the current one).
 */
export async function loadProject(key: string, subpath = "") {
  const { svc, data } = await load(key, subpath, getProject, (p) => p.key);
  return { svc, project: data };
}

/** The board (one consistent read) behind `/projects/[key]`. */
export async function loadBoard(key: string) {
  const { svc, data } = await load(key, "", getBoard, (b) => b.project.key);
  return { svc, board: data };
}

async function load<T>(
  key: string,
  subpath: string,
  read: (svc: ServiceContext, ref: string) => Promise<T>,
  currentKey: (data: T) => string,
) {
  const svc = await userServiceContext();
  try {
    const data = await read(svc, safeDecode(key));
    const current = currentKey(data);
    if (current !== key) redirect(`/projects/${current}${subpath}`);
    return { svc, data };
  } catch (error) {
    if (error instanceof DomainError && error.code === "not_found") notFound();
    throw error;
  }
}

/** A malformed %-escape in the URL is a missing page, not a crash. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    notFound();
  }
}
