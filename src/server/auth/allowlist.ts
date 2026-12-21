/** The only GitHub account that may sign in (ADR-0002, ADR-0005). */
export const DEFAULT_ALLOWED_GITHUB_LOGIN = "joaomarcosbc";

export type GithubAllowlist = {
  login: string;
  /**
   * Optional numeric GitHub user id. Logins can be renamed and then registered by someone else;
   * the id can't. When set, both must match.
   */
  id?: string;
};

export function allowedGithub(): GithubAllowlist {
  const id = process.env.ALLOWED_GITHUB_ID?.trim();
  return {
    login: (process.env.ALLOWED_GITHUB_LOGIN || DEFAULT_ALLOWED_GITHUB_LOGIN).trim(),
    ...(id ? { id } : {}),
  };
}

/** GitHub logins are case-insensitive. */
export function isAllowedGithubLogin(login: unknown, allowed = allowedGithub().login): boolean {
  return (
    typeof login === "string" && login.length > 0 && login.toLowerCase() === allowed.toLowerCase()
  );
}

export function isAllowedGithubIdentity(
  identity: { login: unknown; id: unknown },
  allowed: GithubAllowlist = allowedGithub(),
): boolean {
  if (!isAllowedGithubLogin(identity.login, allowed.login)) return false;
  return allowed.id === undefined || String(identity.id) === allowed.id;
}

/** Error code carried to /login?error=… when another account tries to sign in. */
export const ACCESS_RESTRICTED = "access_restricted";
