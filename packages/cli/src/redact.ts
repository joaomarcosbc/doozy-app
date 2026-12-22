/** Anything shaped like an agent token (`dz_` + base62), even one that isn't the saved token. */
const TOKEN_LIKE = /dz_[0-9A-Za-z]{8,}/g;

export const REDACTED = "dz_***";

/**
 * Removes tokens from text about to be printed. Every line the CLI writes goes through here, so a
 * token can't reach the terminal (or a log) through an error message, a server echo or a bug.
 */
export function redact(text: string, secrets: ReadonlyArray<string | undefined> = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 8) out = out.split(secret).join(REDACTED);
  }
  return out.replace(TOKEN_LIKE, REDACTED);
}
