"use client";

import { Plus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

import { quickCaptureAction, type CaptureState } from "@/app/(app)/task-actions";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { isComposing, isPlainKey, keyboardIsBusy } from "@/lib/keyboard";

export type CaptureProject = { id: string; key: string; name: string };

/**
 * Quick capture (RF-11): `c` on any screen opens it. Title, project (default: Inbox); Enter saves,
 * Shift+Enter saves and opens the card.
 */
export function QuickCapture({ projects }: { projects: CaptureProject[] }) {
  const router = useRouter();
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [result, setResult] = useState<CaptureState>({});
  const [saved, setSaved] = useState<{ ref: string; href: string }>();
  // Not the transition's pending: that lasts until every page has re-rendered, and the next
  // capture shouldn't wait for it.
  const [pending, setPending] = useState(false);
  const title = useRef<HTMLInputElement>(null);

  // Every capture starts empty and in the Inbox (the spec's default), whatever the last one used.
  const start = () => {
    setResult({});
    setProjectId("");
    setOpen(true);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "c" || !isPlainKey(e) || keyboardIsBusy(e.target)) return;
      e.preventDefault(); // the "c" isn't typed into the title
      start();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // The confirmation fades after a few seconds.
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(undefined), 6000);
    return () => clearTimeout(timer);
  }, [saved]);

  const submit = (andOpen: boolean) => {
    const value = title.current?.value ?? "";
    if (pending) return;
    if (!value.trim()) {
      setResult({ fieldErrors: { title: "Informe um título" } });
      title.current?.focus();
      return;
    }
    setPending(true);
    quickCaptureAction(value, projectId || null)
      .then((next) => {
        setResult(next);
        if (!next.ok || !next.ref || !next.href) return;
        setOpen(false);
        if (andOpen) router.push(next.href);
        else setSaved({ ref: next.ref, href: next.href });
      })
      .catch(() => setResult({ message: "Não foi possível salvar. Confira a conexão." }))
      .finally(() => setPending(false));
  };

  const error = result.ok ? undefined : (result.fieldErrors?.title ?? result.message);

  return (
    <>
      <Button variant="ghost" size="sm" aria-keyshortcuts="c" onClick={start}>
        <Plus aria-hidden />
        <span className="sr-only sm:not-sr-only">Capturar</span>
        <kbd className="ml-1 hidden rounded border px-1 font-mono text-[10px] text-muted-foreground sm:inline">
          c
        </kbd>
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Captura rápida</DialogTitle>
            <DialogDescription>
              Enter salva · Shift+Enter salva e abre · sem projeto, vai para a Inbox.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              submit(false);
            }}
          >
            <div className="grid gap-1">
              <Label htmlFor={`${uid}-title`}>Título</Label>
              <Input
                ref={title}
                id={`${uid}-title`}
                name="title"
                required
                maxLength={200}
                autoFocus
                autoComplete="off"
                aria-invalid={!!error}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.shiftKey && !isComposing(e.nativeEvent)) {
                    e.preventDefault();
                    submit(true);
                  }
                }}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor={`${uid}-project`}>Projeto</Label>
              <select
                id={`${uid}-project`}
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm dark:bg-input/30"
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isComposing(e.nativeEvent)) {
                    e.preventDefault();
                    submit(e.shiftKey);
                  }
                }}
              >
                <option value="">Inbox</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.key} · {p.name}
                  </option>
                ))}
              </select>
            </div>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Cancelar
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => submit(true)}
              >
                Salvar e abrir
              </Button>
              <Button type="submit" disabled={pending}>
                Salvar
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {saved ? (
        <p
          role="status"
          className="fixed right-4 bottom-4 z-50 flex items-center gap-3 rounded-lg border bg-popover px-4 py-2 text-sm shadow-lg"
        >
          <span>
            <span className="font-mono">{saved.ref}</span> criado.
          </span>
          <Link href={saved.href} className="font-medium underline">
            Abrir
          </Link>
        </p>
      ) : null}
    </>
  );
}
