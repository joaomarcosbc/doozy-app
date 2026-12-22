import "server-only";

/**
 * GitHub App settings (T2.1, `docs/github-app.md`). Read from the environment here, never in
 * services. Each part is optional so the app runs without the App: no secret → webhooks answer
 * 503; no key → no sync from the API; no slug → no "Instalar" button.
 */
export type GitHubAppCredentials = { appId: number; privateKey: string };

export function githubWebhookSecret(): string | null {
  return process.env.GITHUB_APP_WEBHOOK_SECRET || null;
}

export function githubAppSlug(): string | null {
  return process.env.GITHUB_APP_SLUG || null;
}

export function githubAppCredentials(): GitHubAppCredentials | null {
  const appId = Number(process.env.GITHUB_APP_ID);
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;
  if (!Number.isInteger(appId) || appId <= 0 || !privateKey) return null;
  // A key pasted on one line keeps its line breaks as "\n".
  return {
    appId,
    privateKey: privateKey.includes("\\n") ? privateKey.replaceAll("\\n", "\n") : privateKey,
  };
}

/**
 * The secret Vercel sends to scheduled jobs (`Authorization: Bearer …`). Without it the redelivery
 * job answers 503: it never runs unauthenticated.
 */
export function cronSecret(): string | null {
  const secret = process.env.CRON_SECRET;
  return secret && secret.length >= 16 ? secret : null;
}

/** Where João installs the App or changes its repositories. */
export function githubInstallUrl(slug: string): string {
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
}
