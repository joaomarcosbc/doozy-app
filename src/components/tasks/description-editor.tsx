"use client";

import { useId, useState } from "react";

import { MarkdownView } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

/** Markdown description: rendered (sanitized) when reading, Escrever/Prévia when editing. */
export function DescriptionEditor({
  value,
  pending,
  error,
  onSave,
}: {
  value: string;
  pending: boolean;
  error?: string;
  onSave: (value: string, done: () => void) => void;
}) {
  const uid = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [preview, setPreview] = useState(false);

  return (
    <section aria-labelledby={`${uid}-h`} className="grid gap-2">
      <div className="flex items-center justify-between">
        <h3 id={`${uid}-h`} className="text-sm font-medium">
          Descrição
        </h3>
        {!editing ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDraft(value);
              setPreview(false);
              setEditing(true);
            }}
          >
            Editar descrição
          </Button>
        ) : null}
      </div>
      {!editing ? (
        value.trim() ? (
          <MarkdownView>{value}</MarkdownView>
        ) : (
          <p className="text-sm text-muted-foreground">Sem descrição.</p>
        )
      ) : (
        <div className="grid gap-2">
          <div role="tablist" aria-label="Modo" className="flex gap-1 text-sm">
            {[
              [false, "Escrever"],
              [true, "Prévia"],
            ].map(([isPreview, label]) => (
              <button
                key={String(label)}
                type="button"
                role="tab"
                aria-selected={preview === isPreview}
                className="rounded-md px-2 py-1 aria-selected:bg-muted aria-selected:font-medium"
                onClick={() => setPreview(isPreview as boolean)}
              >
                {label}
              </button>
            ))}
          </div>
          {preview ? (
            <div className="min-h-32 rounded-lg border p-3" role="tabpanel">
              {draft.trim() ? (
                <MarkdownView>{draft}</MarkdownView>
              ) : (
                <p className="text-sm text-muted-foreground">Nada para mostrar.</p>
              )}
            </div>
          ) : (
            <Textarea
              aria-label="Descrição em Markdown"
              rows={10}
              value={draft}
              maxLength={20_000}
              autoFocus
              aria-invalid={!!error}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setEditing(false);
                }
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  onSave(draft, () => setEditing(false));
                }
              }}
            />
          )}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              disabled={pending}
              onClick={() => onSave(draft, () => setEditing(false))}
            >
              Salvar
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancelar
            </Button>
            <span className="text-xs text-muted-foreground">Markdown · ⌘/Ctrl+Enter salva</span>
          </div>
        </div>
      )}
    </section>
  );
}
