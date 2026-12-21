import { MATCH_END, MATCH_START } from "@/lib/schemas/search";

/** A search snippet with its matches highlighted. Plain text: nothing in it is markup. */
export function Snippet({ text, className }: { text: string; className?: string }) {
  const parts = text.split(new RegExp(`(${MATCH_START}[^${MATCH_END}]*${MATCH_END})`, "u"));
  return (
    <span className={className}>
      {parts.map((part, i) =>
        part.startsWith(MATCH_START) && part.endsWith(MATCH_END) ? (
          <mark
            key={i}
            className="rounded-sm bg-yellow-200/70 px-0.5 text-inherit dark:bg-yellow-500/30"
          >
            {part.slice(1, -1)}
          </mark>
        ) : (
          part
        ),
      )}
    </span>
  );
}
