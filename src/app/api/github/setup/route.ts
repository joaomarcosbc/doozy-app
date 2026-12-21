import { redirect } from "next/navigation";

import { getCurrentUser } from "@/server/auth";
import { userActor } from "@/server/auth/actor";
import { getDb } from "@/server/db/client";
import { syncFromGitHub } from "@/server/github/sync";

/**
 * The App's "Setup URL": GitHub sends João here after installing or changing the App's
 * repositories. Syncs from the API (the webhook may not have arrived yet) and goes to the list.
 * Only GitHub's redirect (with `setup_action`) syncs. A sync only reads GitHub, so a forged visit
 * costs a few API calls and can't write anything an attacker chooses.
 */
export async function GET(req: Request) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  if (!new URL(req.url).searchParams.has("setup_action")) redirect("/settings/github");
  try {
    await syncFromGitHub({ db: getDb(), actor: userActor(user) });
  } catch (error) {
    console.error(
      JSON.stringify({ level: "error", where: "github/setup", message: String(error) }),
    );
  }
  redirect("/settings/github");
}
