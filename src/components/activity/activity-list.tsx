import Link from "next/link";

import { describeActivity } from "@/lib/activity";
import { formatDateTime } from "@/lib/dates";
import { SUGGESTION_ORIGIN_LABELS } from "@/lib/labels";
import type { ActivityItem } from "@/server/services/activity";

import { ActorBadge } from "./actor-badge";

/** A history timeline (RF-15): who, what, when, and before → after per field. */
export function ActivityList({
  items,
  label,
  showTask = false,
  today,
}: {
  items: ActivityItem[];
  label: string;
  /** In a project's feed, name the card each entry is about. */
  showTask?: boolean;
  today?: string;
}) {
  if (items.length === 0) {
    return <p className="text-sm text-muted-foreground">Nada registrado ainda.</p>;
  }
  return (
    <ol aria-label={label} className="grid gap-3 border-l pl-4">
      {items.map((item) => {
        const { summary, changes } = describeActivity(item, today);
        return (
          <li key={item.id} className="relative grid gap-1 text-sm">
            <span
              aria-hidden
              className="absolute top-1.5 -left-[1.3rem] size-2 rounded-full border bg-background"
            />
            <p className="flex flex-wrap items-baseline gap-x-1.5">
              <ActorBadge type={item.actor.type} name={item.actor.name} />
              <span>{summary}</span>
              {showTask && item.task ? (
                item.task.href ? (
                  <Link href={item.task.href} className="font-mono text-xs underline">
                    {item.task.ref}
                  </Link>
                ) : (
                  <span className="font-mono text-xs">{item.task.ref}</span>
                )
              ) : null}
              {item.suggestion && item.actor.type === "system" ? (
                // RF-41: the change came from an accepted suggestion; say which.
                <span
                  className="text-xs text-muted-foreground"
                  data-suggestion={item.suggestion.id}
                >
                  via{" "}
                  {item.suggestion.href ? (
                    <Link href={item.suggestion.href} className="underline">
                      sugestão ({SUGGESTION_ORIGIN_LABELS[item.suggestion.origin]})
                    </Link>
                  ) : (
                    `sugestão (${SUGGESTION_ORIGIN_LABELS[item.suggestion.origin]})`
                  )}
                </span>
              ) : null}
              <time
                dateTime={new Date(item.createdAt).toISOString()}
                className="text-xs text-muted-foreground"
              >
                {formatDateTime(item.createdAt)}
              </time>
            </p>
            {changes.length > 0 ? (
              <ul className="grid gap-0.5 text-xs text-muted-foreground">
                {changes.map((c, i) =>
                  c.long ? (
                    <li key={i}>
                      <details>
                        <summary className="cursor-pointer">
                          {c.field}: alterado (ver antes e depois)
                        </summary>
                        <div className="mt-1 grid gap-1 sm:grid-cols-2">
                          <pre className="max-h-48 overflow-auto rounded border p-2 whitespace-pre-wrap">
                            <span className="font-sans font-medium">Antes</span>
                            {"\n"}
                            {c.from}
                          </pre>
                          <pre className="max-h-48 overflow-auto rounded border p-2 whitespace-pre-wrap">
                            <span className="font-sans font-medium">Depois</span>
                            {"\n"}
                            {c.to}
                          </pre>
                        </div>
                      </details>
                    </li>
                  ) : (
                    <li key={i}>
                      {c.from === undefined ? (
                        `${c.field}: alterado`
                      ) : (
                        <>
                          {c.field}: <span className="line-through decoration-1">{c.from}</span> →{" "}
                          <span className="text-foreground">{c.to}</span>
                        </>
                      )}
                    </li>
                  ),
                )}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
