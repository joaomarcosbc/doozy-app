"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

import { searchAction } from "@/app/(app)/search-actions";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { isComposing } from "@/lib/keyboard";
import { STATUS_LABELS } from "@/lib/labels";
import type { SearchResult } from "@/server/services/search";

import { Snippet } from "./snippet";

const DEBOUNCE_MS = 120;

/**
 * The `/` palette (RF-13): results while typing, ↑/↓ to pick, Enter opens the card (or, with
 * nothing picked, the full search page with filters).
 */
export function SearchPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const uid = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searched, setSearched] = useState("");
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(-1);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Only the latest request's answer is shown; slower, older ones are dropped.
  const seq = useRef(0);
  const inFlight = useRef<{ id: number; request: Promise<SearchResult[] | null> }>(undefined);
  const list = useRef<HTMLUListElement>(null);

  // The picked option stays in view while moving with the arrows.
  useEffect(() => {
    if (active < 0) return;
    list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

  useEffect(() => () => clearTimeout(timer.current), []);

  const reset = () => {
    clearTimeout(timer.current);
    seq.current++;
    setQuery("");
    setResults([]);
    setSearched("");
    setFailed(false);
    setActive(-1);
  };

  const change = (next: boolean) => {
    if (next) reset();
    onOpenChange(next);
  };

  const search = (value: string) => {
    setQuery(value);
    clearTimeout(timer.current);
    const id = ++seq.current;
    if (!value.trim()) {
      setResults([]);
      setSearched("");
      setActive(-1);
      return;
    }
    timer.current = setTimeout(() => void run(value, id), DEBOUNCE_MS);
  };

  /** Runs the search; the answer is shown only if no newer one was asked for. Null on failure. */
  const run = (value: string, id: number): Promise<SearchResult[] | null> => {
    const request = searchAction(value)
      .then((found) => {
        if (id === seq.current) {
          setResults(found);
          setSearched(value);
          setFailed(false);
          setActive(found.length > 0 ? 0 : -1);
        }
        return found;
      })
      .catch(() => {
        if (id === seq.current) setFailed(true);
        return null;
      });
    inFlight.current = { id, request };
    return request;
  };

  const go = (href: string) => {
    onOpenChange(false);
    router.push(href);
  };
  const allResults = () => go(`/search?${new URLSearchParams({ q: query.trim() })}`);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposing(e.nativeEvent)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (results.length === 0) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((i) => (i + step + results.length) % results.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const picked = results[active];
      if (picked && searched === query) return go(picked.href);
      if (!query.trim()) return;
      // Enter right after typing (`sca-42` ⏎): wait for this query's own answer and open its exact
      // card, rather than act on what an older query found.
      clearTimeout(timer.current);
      const id = seq.current;
      const answer = inFlight.current?.id === id ? inFlight.current.request : run(query, id);
      void answer.then((found) => {
        if (id !== seq.current || found === null) return;
        if (found[0]?.exact) go(found[0].href);
        else allResults();
      });
    }
  };

  const listId = `${uid}-results`;
  const optionId = (i: number) => `${uid}-option-${i}`;
  const stale = searched !== query;

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        className="top-[15%] translate-y-0 gap-0 p-0 sm:max-w-xl"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">Buscar</DialogTitle>
        <DialogDescription className="sr-only">
          Título, descrição, comentários ou CHAVE-N. Setas escolhem, Enter abre.
        </DialogDescription>
        <input
          role="combobox"
          aria-label="Buscar"
          aria-expanded={results.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? optionId(active) : undefined}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
          placeholder="Buscar tarefas ou CHAVE-N…"
          value={query}
          onChange={(e) => search(e.target.value)}
          onKeyDown={onKeyDown}
          className="h-12 w-full rounded-t-xl border-b bg-transparent px-4 text-base outline-none placeholder:text-muted-foreground"
        />
        <ul
          ref={list}
          id={listId}
          role="listbox"
          aria-label="Resultados"
          aria-busy={stale && !!query.trim()}
          className="max-h-[50vh] overflow-y-auto p-1"
        >
          {results.map((r, i) => (
            <li
              key={r.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              onMouseMove={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()} // keep focus in the input
              onClick={() => go(r.href)}
              className="flex cursor-pointer flex-col gap-0.5 rounded-lg px-3 py-2 aria-selected:bg-accent"
            >
              <span className="flex items-baseline gap-2">
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{r.ref}</span>
                <span className="truncate font-medium">{r.title}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  {r.archived ? "Arquivado · " : ""}
                  {STATUS_LABELS[r.status]}
                </span>
              </span>
              {r.snippet ? (
                <Snippet text={r.snippet} className="truncate text-xs text-muted-foreground" />
              ) : null}
            </li>
          ))}
        </ul>
        <div className="flex items-center justify-between gap-3 border-t px-4 py-2 text-xs text-muted-foreground">
          <span role="status">
            {failed
              ? "Não foi possível buscar. Confira a conexão."
              : query.trim() && !stale && results.length === 0
                ? "Nada encontrado."
                : query.trim() && !stale
                  ? `${results.length} ${results.length === 1 ? "resultado" : "resultados"} · ↑↓ escolhe · Enter abre`
                  : "↑↓ escolhe · Enter abre · Esc fecha"}
          </span>
          {query.trim() ? (
            <button type="button" className="underline" onClick={allResults}>
              Busca com filtros
            </button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
