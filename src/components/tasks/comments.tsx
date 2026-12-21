"use client";

import { useId, useState } from "react";

import {
  addCommentAction,
  deleteCommentAction,
  updateCommentAction,
} from "@/app/(app)/comment-actions";
import { ActorBadge } from "@/components/activity/actor-badge";
import { MarkdownView } from "@/components/markdown";
import { useMutation } from "@/components/tasks/use-mutation";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime } from "@/lib/dates";
import type { CommentView } from "@/server/services/comments";

/** ⌘/Ctrl+Enter sends, as in most comment boxes. */
const isSend = (e: React.KeyboardEvent) =>
  e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing;

/** Comments on a card (RF-09): Markdown, with the author; each author edits their own. */
export function Comments({ taskId, comments }: { taskId: string; comments: CommentView[] }) {
  const uid = useId();
  const { pending, result, run } = useMutation();
  const [draft, setDraft] = useState("");
  const error = result.ok ? undefined : (result.fieldErrors?.bodyMd ?? result.message);

  const send = () => {
    if (pending) return;
    if (!draft.trim()) return;
    run(
      () => addCommentAction(taskId, draft),
      () => setDraft(""),
    );
  };

  return (
    <section aria-labelledby={`${uid}-h`} className="grid gap-3">
      <h3 id={`${uid}-h`} className="text-sm font-medium">
        Comentários{comments.length > 0 ? ` (${comments.length})` : ""}
      </h3>
      {comments.length > 0 ? (
        <ol aria-label="Comentários" className="grid gap-3">
          {comments.map((c) => (
            <CommentItem key={c.id} comment={c} />
          ))}
        </ol>
      ) : null}
      <form
        className="grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <label htmlFor={`${uid}-new`} className="sr-only">
          Novo comentário
        </label>
        <Textarea
          id={`${uid}-new`}
          placeholder="Escreva um comentário (Markdown)"
          value={draft}
          maxLength={20_000}
          aria-invalid={!!error}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isSend(e)) {
              e.preventDefault();
              send();
            }
          }}
        />
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex items-center justify-end gap-2">
          <span className="text-xs text-muted-foreground">⌘/Ctrl+Enter envia</span>
          <Button type="submit" size="sm" disabled={pending || !draft.trim()}>
            Comentar
          </Button>
        </div>
      </form>
    </section>
  );
}

function CommentItem({ comment }: { comment: CommentView }) {
  const uid = useId();
  const { pending, result, run } = useMutation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.bodyMd);
  const [confirming, setConfirming] = useState(false);
  const error = result.ok ? undefined : (result.fieldErrors?.bodyMd ?? result.message);

  const save = () => {
    if (pending) return;
    run(
      () => updateCommentAction(comment.id, comment.version, draft),
      () => setEditing(false),
    );
  };

  return (
    <li aria-labelledby={`${uid}-by`} className="grid gap-1 rounded-lg border p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <p id={`${uid}-by`} className="flex flex-wrap items-baseline gap-x-1.5">
          <ActorBadge type={comment.actorType} name={comment.actorName} />
          <time
            dateTime={new Date(comment.createdAt).toISOString()}
            className="text-xs text-muted-foreground"
          >
            {formatDateTime(comment.createdAt)}
          </time>
          {comment.editedAt ? (
            <span className="text-xs text-muted-foreground">(editado)</span>
          ) : null}
        </p>
        {comment.mine && !editing ? (
          <div className="flex gap-1">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setDraft(comment.bodyMd);
                setConfirming(false);
                setEditing(true);
              }}
            >
              Editar
            </Button>
            {confirming ? (
              <>
                <Button
                  variant="destructive"
                  size="xs"
                  disabled={pending}
                  onClick={() => run(() => deleteCommentAction(comment.id, comment.version))}
                >
                  Confirmar exclusão
                </Button>
                <Button variant="ghost" size="xs" onClick={() => setConfirming(false)}>
                  Cancelar
                </Button>
              </>
            ) : (
              <Button variant="ghost" size="xs" onClick={() => setConfirming(true)}>
                Excluir
              </Button>
            )}
          </div>
        ) : null}
      </div>
      {editing ? (
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <label htmlFor={`${uid}-edit`} className="sr-only">
            Editar comentário
          </label>
          <Textarea
            id={`${uid}-edit`}
            value={draft}
            maxLength={20_000}
            autoFocus
            aria-invalid={!!error}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isSend(e)) {
                e.preventDefault();
                save();
              } else if (e.key === "Escape") {
                e.preventDefault(); // not the panel's Escape
                setEditing(false);
              }
            }}
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancelar
            </Button>
            <Button type="submit" size="sm" disabled={pending || !draft.trim()}>
              Salvar comentário
            </Button>
          </div>
        </form>
      ) : (
        <MarkdownView className="text-sm">{comment.bodyMd}</MarkdownView>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </li>
  );
}
