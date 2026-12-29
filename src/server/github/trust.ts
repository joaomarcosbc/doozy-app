import { z } from "zod";

/**
 * Who opened a pull request, as a `pull_request` webhook (or `GET /pulls/{n}`) tells it. The app
 * repo is public: anyone can open a fork PR whose title cites `KEY-N`. Such a PR is still linked
 * to the card, but it moves nothing and isn't reviewed on its own (T2.8, T3.6).
 */
export const pullRequestAuthor = {
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    /** Null when the fork was deleted. */
    repo: z.object({ full_name: z.string() }).nullable().optional(),
  }),
  user: z.object({ login: z.string() }).nullable().optional(),
  author_association: z.string().nullable().optional(),
};

/** GitHub's `author_association` values for people with a say in the repo. */
const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * A PR from a branch of the repo itself (only people with push access can make one), or from
 * the repo's owner, a member or a collaborator. A missing head repo counts as a fork.
 */
export function isTrustedPullRequest(pr: {
  baseRepo: string;
  headRepo: string | null | undefined;
  authorAssociation: string | null | undefined;
}): boolean {
  if (pr.headRepo && pr.headRepo.toLowerCase() === pr.baseRepo.toLowerCase()) return true;
  return TRUSTED_ASSOCIATIONS.has((pr.authorAssociation ?? "").toUpperCase());
}
