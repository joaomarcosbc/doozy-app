/**
 * Comparable keys for a project's brain (T3.8): two projects share a brain when they name the
 * same GitHub repo or the same local folder, and a plan when they also read the same file in it.
 * The AI context uses this to keep a brain shared with a project without AI out of every request.
 * Pure.
 */

/**
 * A local brain folder as a comparable key: `~` and a home folder (`/Users/x/`, `/home/x/`) are the
 * same, `.` and `..` resolved, slashes collapsed, no trailing slash, case folded (macOS folders
 * aren't case-sensitive). Two spellings of one folder match; it errs towards "the same".
 */
export function normalizeLocalPath(path: string): string {
  const p = path
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/(?:users|home)\/[^/]+(?=\/|$)/i, "~");
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  const rooted = p.startsWith("/") ? "/" : "";
  return `${rooted}${out.join("/")}`.toLowerCase();
}

/** A plan file's path inside its brain, comparable (`./`, a leading `/`, case). */
export function normalizePlanPath(path: string): string {
  return normalizeLocalPath(path).replace(/^\/+/, "");
}

export type BrainFields = {
  brainRepo: string | null;
  brainLocalPath: string | null;
  planPath: string | null;
};

/** The keys that name a project's brain: its GitHub repo and its local folder. */
export function brainKeys(p: BrainFields): string[] {
  return [
    p.brainRepo?.trim() ? `repo:${p.brainRepo.trim().toLowerCase()}` : null,
    p.brainLocalPath?.trim() ? `path:${normalizeLocalPath(p.brainLocalPath)}` : null,
  ].filter((k): k is string => k !== null);
}

/** The keys of a project's plan file, one per key of its brain; none without a plan path. */
export function planKeys(p: BrainFields): string[] {
  if (!p.planPath?.trim()) return [];
  const plan = normalizePlanPath(p.planPath);
  return brainKeys(p).map((k) => `${k}#${plan}`);
}
