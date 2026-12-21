"use server";

import { refresh } from "next/cache";

import { requireUser } from "@/server/auth";
import { userActor } from "@/server/auth/actor";
import { getDb } from "@/server/db/client";
import { syncFromGitHub } from "@/server/github/sync";

export type SyncState =
  { status: "idle" } | { status: "done"; message: string } | { status: "error"; message: string };

export async function syncGitHubAction(): Promise<SyncState> {
  const user = await requireUser();
  try {
    const result = await syncFromGitHub({ db: getDb(), actor: userActor(user) });
    if (result.status === "not_configured") {
      return {
        status: "error",
        message: "A chave da GitHub App não está configurada no servidor.",
      };
    }
    refresh();
    const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    return {
      status: "done",
      message: `Atualizado: ${plural(result.installations, "instalação", "instalações")}, ${plural(result.repos, "repositório", "repositórios")}.`,
    };
  } catch (error) {
    console.error(
      JSON.stringify({ level: "error", where: "syncGitHubAction", message: String(error) }),
    );
    return {
      status: "error",
      message: "Não consegui falar com o GitHub. Confira a App e tente de novo.",
    };
  }
}
