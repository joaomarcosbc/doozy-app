import Link from "next/link";

import { formatDateTime } from "@/lib/dates";
import {
  digestNotice,
  digestSections,
  digestTitle,
  EMAIL_STATUS_LABELS,
  EMPTY_SECTION,
  formatUsd,
  stalledLine,
  STALLED_TITLE,
  statsLine,
  suggestionHref,
  suggestionLine,
  SUGGESTIONS_TITLE,
  type DigestLink,
  type DigestView,
} from "@/lib/digest";

/** The anchor of a digest on `/digests` (the API's `url` points here). */
export const digestAnchor = (v: Pick<DigestView, "project" | "periodStart">) =>
  `${v.project ? v.project.key : "geral"}-${v.periodStart}`;

/**
 * One digest (T3.3), from the same pieces as its e-mail (`renderDigestEmail` in `src/lib/digest`):
 * title, notice, summary, numbers, the four sections with their cards and PRs, the suggestions,
 * the stalled projects, the cost and the e-mail's state. Reads nothing: it gets the stored digest.
 */
export function DigestCard({ digest, action }: { digest: DigestView; action?: React.ReactNode }) {
  const notice = digestNotice(digest);
  const sections = digestSections(digest);
  const titleId = `${digestAnchor(digest)}-title`;
  return (
    <article
      id={digestAnchor(digest)}
      aria-labelledby={titleId}
      className="grid grid-cols-[minmax(0,1fr)] gap-3 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 id={titleId} className="font-semibold">
          {digest.project ? (
            <Link href={`/projects/${digest.project.key}`} className="hover:underline">
              {digestTitle(digest)}
            </Link>
          ) : (
            digestTitle(digest)
          )}
        </h3>
        {action}
      </div>
      {notice ? (
        <p
          role={digest.status === "running" ? "status" : "note"}
          className="rounded-md bg-muted px-3 py-2 text-sm font-medium"
        >
          {notice}
        </p>
      ) : null}
      {digest.content ? <p className="text-sm">{digest.content.summary}</p> : null}
      {digest.stats ? (
        <p className="text-xs text-muted-foreground">{statsLine(digest.stats)}</p>
      ) : null}
      {sections.map((section) => (
        <section key={section.id} aria-label={section.title} className="grid gap-1">
          <h4 className="text-sm font-medium">{section.title}</h4>
          {section.items.length === 0 ? (
            <p className="text-sm text-muted-foreground">{EMPTY_SECTION}</p>
          ) : (
            <ul className="grid list-disc gap-1 pl-5 text-sm">
              {section.items.map((item, i) => (
                <li key={i}>
                  {item.text}
                  {item.cards.length + item.pullRequests.length > 0 ? (
                    <>
                      {" "}
                      (
                      {item.cards.map((c, j) => (
                        <Cited key={c.ref} link={c} first={j === 0} />
                      ))}
                      {item.pullRequests.map((p, j) => (
                        <Cited
                          key={p.ref}
                          link={p}
                          external
                          first={j === 0 && item.cards.length === 0}
                        />
                      ))}
                      )
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
      {digest.suggestions.length > 0 ? (
        <section aria-label={SUGGESTIONS_TITLE} className="grid gap-1">
          <h4 className="text-sm font-medium">{SUGGESTIONS_TITLE}</h4>
          <ul className="grid list-disc gap-1 pl-5 text-sm">
            {digest.suggestions.map((s) => (
              <li key={s.id}>
                <Link href={suggestionHref(s)} className="underline">
                  {suggestionLine(s)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {digest.stalled.length > 0 ? (
        <section aria-label={STALLED_TITLE} className="grid gap-1">
          <h4 className="text-sm font-medium">{STALLED_TITLE}</h4>
          <ul className="grid list-disc gap-1 pl-5 text-sm">
            {digest.stalled.map((s) => (
              <li key={s.key}>
                <Link href={`/projects/${s.key}`} className="hover:underline">
                  {stalledLine(s)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        <span>Custo: {formatUsd(digest.costUsd)}</span>
        {digest.emailStatus ? <span>{EMAIL_STATUS_LABELS[digest.emailStatus]}</span> : null}
        <span>Gerado em {formatDateTime(digest.generatedAt)}</span>
      </p>
    </article>
  );
}

function Cited({
  link,
  external,
  first,
}: {
  link: DigestLink;
  external?: boolean;
  first: boolean;
}) {
  return (
    <>
      {first ? null : ", "}
      {external ? (
        <a
          href={link.href}
          title={link.title}
          className="underline"
          rel="noreferrer"
          target="_blank"
        >
          {link.ref}
        </a>
      ) : (
        <Link href={link.href} title={link.title} className="underline">
          {link.ref}
        </Link>
      )}
    </>
  );
}
