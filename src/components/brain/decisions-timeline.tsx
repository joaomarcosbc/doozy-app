"use client";

import { ExternalLink, Search } from "lucide-react";
import { useDeferredValue, useId, useState } from "react";

import { MarkdownView } from "@/components/markdown";
import { Input } from "@/components/ui/input";

export type TimelineDecision = {
  id: string;
  dateText: string;
  /** `YYYY-MM-DD`, or null when the brain's date isn't dd/mm/aaaa. */
  decidedOn: string | null;
  decisionMd: string;
  adrMd: string | null;
  /** The ADR cell's links, resolved; `url` null when it can't be followed from here. */
  links: Array<{ label: string; href: string; url: string | null }>;
};

/** Lowercase, without accents: "Decisão" matches "decisao". */
const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** The decisions log as a timeline (RF-27, PRD 5.11), filtered by text as you type. */
export function DecisionsTimeline({ decisions }: { decisions: TimelineDecision[] }) {
  const uid = useId();
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const words = fold(deferred).split(/\s+/).filter(Boolean);
  const shown =
    words.length === 0
      ? decisions
      : decisions.filter((d) => {
          const text = fold(`${d.dateText} ${d.decisionMd} ${d.adrMd ?? ""}`);
          return words.every((w) => text.includes(w));
        });

  return (
    <div className="grid gap-4">
      <div className="grid gap-1.5">
        <label htmlFor={`${uid}-q`} className="text-sm font-medium">
          Filtrar decisões
        </label>
        <div className="relative">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id={`${uid}-q`}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Texto, data ou ADR"
            className="pl-8"
          />
        </div>
        <p aria-live="polite" className="text-xs text-muted-foreground">
          {words.length === 0
            ? `${decisions.length} ${decisions.length === 1 ? "decisão" : "decisões"}`
            : `${shown.length} de ${decisions.length} ${decisions.length === 1 ? "decisão" : "decisões"}`}
        </p>
      </div>
      {shown.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          Nenhuma decisão com esse texto.
        </p>
      ) : (
        <ol aria-label="Linha do tempo das decisões" className="grid gap-0 border-l pl-0">
          {shown.map((d) => (
            <li
              key={d.id}
              aria-label={d.dateText}
              className="relative grid grid-cols-[minmax(0,1fr)] gap-1 pb-5 pl-5 text-sm"
            >
              <span
                aria-hidden
                className="absolute top-1.5 -left-[5px] size-2.5 rounded-full border-2 border-background bg-foreground/60"
              />
              {d.decidedOn ? (
                <time dateTime={d.decidedOn} className="text-xs font-medium text-muted-foreground">
                  {d.dateText}
                </time>
              ) : (
                <span className="text-xs font-medium text-muted-foreground">{d.dateText}</span>
              )}
              <MarkdownView>{d.decisionMd}</MarkdownView>
              {d.adrMd ? <AdrLinks decision={d} /> : null}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function AdrLinks({ decision: d }: { decision: TimelineDecision }) {
  if (d.links.length === 0) {
    return <p className="text-xs text-muted-foreground">{d.adrMd}</p>;
  }
  return (
    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs" aria-label="ADR">
      {d.links.map((link, i) => (
        <li key={i}>
          {link.url ? (
            <a
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-muted-foreground underline underline-offset-4 hover:text-foreground"
            >
              {link.label}
              <ExternalLink aria-hidden className="size-3" />
            </a>
          ) : (
            <span className="text-muted-foreground" title={link.href}>
              {link.label} (<code>{link.href}</code>)
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
