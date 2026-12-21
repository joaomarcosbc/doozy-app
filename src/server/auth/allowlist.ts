/** The only GitHub account that may sign in (ADR-0002, ADR-0005). */
export const DEFAULT_ALLOWED_GITHUB_LOGIN = "joaomarcosbc";

export function allowedGithubLogin(): string {
  return (process.env.ALLOWED_GITHUB_LOGIN || DEFAULT_ALLOWED_GITHUB_LOGIN).trim();
}

/** GitHub logins are case-insensitive. */
export function isAllowedGithubLogin(login: unknown, allowed = allowedGithubLogin()): boolean {
  return (
    typeof login === "string" && login.length > 0 && login.toLowerCase() === allowed.toLowerCase()
  );
}

/** Error code carried to /login?error=… when another account tries to sign in. */
export const ACCESS_RESTRICTED = "access_restricted";
