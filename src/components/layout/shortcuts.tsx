"use client";

import { Keyboard, Search } from "lucide-react";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState } from "react";

import { SearchPalette } from "@/components/search/search-palette";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { isPlainKey, keyboardIsBusy } from "@/lib/keyboard";
import { GO_TO, SEQUENCE_TIMEOUT_MS, SHORTCUTS } from "@/lib/shortcuts";

/**
 * The global shortcuts (RF-14) other than `c` (quick capture has its own): `/` search,
 * `g h`/`g i`/`g p` navigation, `?` this list.
 */
export function Shortcuts() {
  const router = useRouter();
  const [searching, setSearching] = useState(false);
  const [help, setHelp] = useState(false);
  const pendingG = useRef(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isPlainKey(e) || keyboardIsBusy(e.target)) {
        pendingG.current = 0;
        return;
      }
      if (pendingG.current && Date.now() - pendingG.current < SEQUENCE_TIMEOUT_MS) {
        pendingG.current = 0;
        const href = GO_TO[e.key.toLowerCase()];
        if (href) {
          e.preventDefault();
          router.push(href);
          return;
        }
      }
      pendingG.current = 0;
      if (e.key === "g") {
        pendingG.current = Date.now();
      } else if (e.key === "/") {
        e.preventDefault(); // the "/" isn't typed into the search
        setSearching(true);
      } else if (e.key === "?") {
        e.preventDefault();
        setHelp(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router]);

  return (
    <>
      <Button variant="ghost" size="sm" aria-keyshortcuts="/" onClick={() => setSearching(true)}>
        <Search aria-hidden />
        <span className="sr-only sm:not-sr-only">Buscar</span>
        <kbd className="ml-1 hidden rounded border px-1 font-mono text-[10px] text-muted-foreground sm:inline">
          /
        </kbd>
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="hidden sm:inline-flex"
        aria-label="Atalhos de teclado"
        aria-keyshortcuts="?"
        title="Atalhos (?)"
        onClick={() => setHelp(true)}
      >
        <Keyboard aria-hidden />
      </Button>

      <SearchPalette open={searching} onOpenChange={setSearching} />

      <Dialog open={help} onOpenChange={setHelp}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Atalhos de teclado</DialogTitle>
            <DialogDescription>
              Funcionam em qualquer tela, fora dos campos de texto.
            </DialogDescription>
          </DialogHeader>
          <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2">
            {SHORTCUTS.map(({ keys, label }) => (
              <Fragment key={label}>
                <dt className="flex gap-1">
                  {keys.map((k, i) => (
                    <Fragment key={i}>
                      {i > 0 ? <span className="text-xs text-muted-foreground">depois</span> : null}
                      <kbd className="min-w-6 rounded border px-1.5 text-center font-mono text-xs">
                        {k}
                      </kbd>
                    </Fragment>
                  ))}
                </dt>
                <dd>{label}</dd>
              </Fragment>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </>
  );
}
