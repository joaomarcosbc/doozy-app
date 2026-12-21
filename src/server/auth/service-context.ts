import "server-only";

import { getDb } from "@/server/db/client";
import type { ServiceContext } from "@/server/services/context";

import { userActor } from "./actor";
import { requireUser } from "./index";

/**
 * Service context for pages and Server Actions: João's session (or a redirect to /login) and the
 * app's database. Reads the request first, so it's safe under Cache Components.
 */
export async function userServiceContext(): Promise<ServiceContext> {
  const user = await requireUser();
  return { db: getDb(), actor: userActor(user) };
}
