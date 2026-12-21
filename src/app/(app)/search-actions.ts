"use server";

import { userServiceContext } from "@/server/auth/service-context";
import { searchTasks, type SearchResult } from "@/server/services/search";

/** The `/` palette's results while typing (RF-13): the top matches, no filters. */
export async function searchAction(q: string): Promise<SearchResult[]> {
  const svc = await userServiceContext();
  if (typeof q !== "string") return [];
  return searchTasks(svc, { q: q.slice(0, 200), limit: 8 });
}
