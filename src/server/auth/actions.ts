"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { getAuth } from ".";

/** Starts the GitHub OAuth flow. The nextCookies plugin stores the state cookie. */
export async function signInWithGithub() {
  const requestHeaders = await headers();
  const { url } = await getAuth().api.signInSocial({
    body: { provider: "github", callbackURL: "/today", errorCallbackURL: "/login" },
    headers: requestHeaders,
  });
  if (!url) redirect("/login?error=unavailable");
  redirect(url);
}

export async function signOut() {
  const requestHeaders = await headers();
  await getAuth().api.signOut({ headers: requestHeaders });
  redirect("/login");
}
