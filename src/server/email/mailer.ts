import type { DigestEmail } from "@/lib/digest";

/**
 * Where the weekly digest's e-mail goes out (T3.3, RF-44). A port: the digest service renders the
 * message (`renderDigestEmail`, the screen's content) and hands it here, so wiring a provider is
 * one adapter that implements `send`. None is wired yet: the provider is picked and provisioned
 * through the Vercel Marketplace by João (docs/ai.md, "E-mail"). Until then every digest records
 * `email_status = 'not_configured'`.
 */
export type DigestMailer = {
  /** False: nothing is sent and the digest says `not_configured`. */
  configured: boolean;
  /**
   * Sends to João. Throws when the provider refuses; the digest then says `failed`. Given up on
   * after `DIGEST_SEND_TIMEOUT_MS` (also `failed`); an adapter should pass `signal` to its request.
   */
  send(message: DigestEmail, options?: { signal?: AbortSignal }): Promise<void>;
};

export const notConfiguredMailer: DigestMailer = {
  configured: false,
  async send() {
    throw new Error("No e-mail provider is configured");
  },
};

/**
 * The mailer for this server. Always the "not configured" one for now: the adapter for the
 * provider João provisions replaces this body (reading its key, `DIGEST_EMAIL_FROM` and
 * `DIGEST_EMAIL_TO` here and nowhere else).
 */
export function digestMailer(): DigestMailer {
  return notConfiguredMailer;
}

/** The app's public URL, for the e-mail's absolute links. */
export function appBaseUrl(env: Record<string, string | undefined> = process.env): string {
  return env.BETTER_AUTH_URL?.trim() || "https://doozy.joaomarcos.dev";
}
