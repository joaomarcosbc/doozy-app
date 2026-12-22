import {
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
} from "lucide-react";
import { useId } from "react";

import { CiBadge } from "@/components/tasks/ci-badge";
import { PR_STATE_LABELS } from "@/lib/github";
import type { TaskLink } from "@/server/services/github-links";

/**
 * The card's GitHub (T2.8, RF-28/29): PRs with their state and CI, branches, then commits. Links
 * come from webhooks: a branch, PR or commit that cites the card.
 */
export function GitHubLinks({ links }: { links: TaskLink[] }) {
  const uid = useId();
  if (links.length === 0) return null;
  return (
    <section aria-labelledby={`${uid}-gh`} className="grid min-w-0 gap-2">
      <h3 id={`${uid}-gh`} className="text-sm font-medium">
        GitHub
      </h3>
      <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5 text-sm">
        {links.map((l) => (
          <li key={l.id} className="flex min-w-0 items-center gap-2">
            <LinkIcon link={l} />
            <a
              href={l.url}
              target="_blank"
              rel="noopener noreferrer"
              className="min-w-0 flex-1 truncate underline-offset-4 hover:underline"
            >
              {l.kind === "pr" ? (
                <>
                  <span className="text-muted-foreground">#{l.ref}</span> {l.title}
                </>
              ) : l.kind === "commit" ? (
                <>
                  <span className="font-mono text-muted-foreground">{l.ref.slice(0, 7)}</span>{" "}
                  {l.title}
                </>
              ) : (
                <span className="font-mono">{l.ref}</span>
              )}
            </a>
            {l.kind === "pr" ? (
              <span className="shrink-0 text-xs text-muted-foreground">
                {PR_STATE_LABELS[l.state ?? "open"] ?? l.state}
              </span>
            ) : l.kind === "branch" && l.state === "deleted" ? (
              <span className="shrink-0 text-xs text-muted-foreground">apagada</span>
            ) : null}
            {l.kind === "pr" && l.ci ? <CiBadge ci={l.ci} /> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function LinkIcon({ link }: { link: TaskLink }) {
  const cls = "size-4 shrink-0 text-muted-foreground";
  if (link.kind === "branch") return <GitBranch aria-label="Branch" className={cls} />;
  if (link.kind === "commit") return <GitCommitHorizontal aria-label="Commit" className={cls} />;
  if (link.state === "merged") return <GitMerge aria-label="PR" className={cls} />;
  if (link.state === "closed") return <GitPullRequestClosed aria-label="PR" className={cls} />;
  return <GitPullRequest aria-label="PR" className={cls} />;
}
