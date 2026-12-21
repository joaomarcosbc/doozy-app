"use server";

import { refresh } from "next/cache";

import type { TokenScope } from "@/lib/domain";
import type { CreateAgentTokenInput } from "@/lib/schemas/token";
import { requireUser } from "@/server/auth";
import { userActor } from "@/server/auth/actor";
import { getDb } from "@/server/db/client";
import type { ServiceContext } from "@/server/services/context";
import { isDomainError } from "@/server/services/errors";
import { createAgentToken, revokeAgentToken } from "@/server/services/tokens";

export type CreateTokenState =
  | { status: "idle" }
  | { status: "error"; message: string; fields: { name?: string; scope?: string } }
  | { status: "created"; name: string; scope: TokenScope; value: string };

/** Token management is João's session only (the service checks it again). */
async function userContext(): Promise<ServiceContext> {
  const user = await requireUser();
  return { db: getDb(), actor: userActor(user) };
}

export async function createTokenAction(
  _previous: CreateTokenState,
  formData: FormData,
): Promise<CreateTokenState> {
  const svc = await userContext();
  const input = { name: formData.get("name"), scope: formData.get("scope") };
  try {
    const { token, value } = await createAgentToken(svc, input as CreateAgentTokenInput);
    refresh();
    // The only time the value leaves the server.
    return { status: "created", name: token.name, scope: token.scope, value };
  } catch (error) {
    if (isDomainError(error) && error.code === "validation_failed") {
      const issues = (error.details.issues ?? []) as Array<{ path: string; message: string }>;
      const fields: { name?: string; scope?: string } = {};
      for (const issue of issues) {
        if (issue.path === "name" || issue.path === "scope") fields[issue.path] ??= issue.message;
      }
      return { status: "error", message: "Confira os campos.", fields };
    }
    throw error;
  }
}

export async function revokeTokenAction(id: string): Promise<void> {
  const svc = await userContext();
  await revokeAgentToken(svc, id);
  refresh();
}
