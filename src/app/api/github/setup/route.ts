import { redirect } from "next/navigation";

import { getCurrentUser } from "@/server/auth";
import { userActor } from "@/server/auth/actor";
import { getDb } from "@/server/db/client";
import { syncFromGitHub } from "@/server/github/sync";

/**
 * The App's "Setup URL": GitHub sends João here after installing or changing the App's
 * repositories. Syncs from the API (the webhook may not have arrived yet) and goes to the list.
 * A sync only reads GitHub, so a forged visit can't do harm.
 */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  try {
    await syncFromGitHub({ db: getDb(), actor: userActor(user) });
  } catch (error) {
    console.error(
      JSON.stringify({ level: "error", where: "github/setup", message: String(error) }),
    );
  }
  redirect("/settings/github");
}
