"use client";

import { Archive, ArchiveRestore, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";

import {
  deleteTaskAction,
  setTaskArchivedAction,
  triageTaskAction,
  updateTaskAction,
} from "@/app/(app)/task-actions";
import { AiActionButton } from "@/components/ai/ai-action-button";
import { PlanDivergenceNotice } from "@/components/tasks/plan-divergence";
import { ChecklistEditor } from "@/components/tasks/checklist-editor";
import { CopyPromptButton } from "@/components/tasks/copy-prompt-button";
import { CriteriaReview, type ReviewSummary } from "@/components/tasks/criteria-review";
import { DependenciesEditor } from "@/components/tasks/dependencies-editor";
import { GitHubLinks } from "@/components/tasks/github-links";
import { Comments } from "@/components/tasks/comments";
import { DescriptionEditor } from "@/components/tasks/description-editor";
import { LabelsEditor } from "@/components/tasks/labels-editor";
import { PlanContent } from "@/components/tasks/plan-content";
import type { CaptureProject } from "@/components/tasks/quick-capture";
import { useMutation } from "@/components/tasks/use-mutation";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { daysBetween } from "@/lib/dates";
import { TASK_PRIORITIES, TASK_STATUSES } from "@/lib/domain";
import { PRIORITY_LABELS, STATUS_LABELS } from "@/lib/labels";
import type { UpdateTaskInput } from "@/lib/schemas/task";
import type { CommentView } from "@/server/services/comments";
import type { TaskPlanContext } from "@/server/services/task-plan";
import type { TaskDetail } from "@/server/services/tasks";

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm disabled:opacity-50 dark:bg-input/30";

export function TaskPanel({
  task,
  projectLabels,
  today,
  projects = [],
  comments,
  history,
  plan,
  agentPrompt,
  ai,
  review,
  agentSessions,
}: {
  /** The criteria reviewer (T3.6): project cards only. */
  review?: { blocker: string | null; reviews: ReviewSummary[] };
  /** Agents' sessions on this card (T3.6, RF-49), rendered on the server; null when none. */
  agentSessions?: React.ReactNode;
  task: TaskDetail;
  /** The AI actions (T3.5): why each is off (PT-BR), or null when it can run. Project cards. */
  ai?: { split: string | null; criteria: string | null };
  /** Phase, dependencies and brain of a project card (T2.5). */
  plan?: TaskPlanContext;
  /** "Copiar prompt para agente" (PRD 5.13); project cards only. */
  agentPrompt?: string;
  comments: CommentView[];
  /** The card's history, rendered on the server. */
  history: React.ReactNode;
  projectLabels: string[];
  today: string;
  /** Inbox cards: the projects it can be triaged into. */
  projects?: CaptureProject[];
}) {
  const router = useRouter();
  const params = useSearchParams();
  // Back to the board as it was (a phase filter, lanes: T2.6).
  const boardUrl = task.project
    ? `/projects/${task.project.key}${params.size > 0 ? `?${params.toString()}` : ""}`
    : "/inbox";
  const { pending, result, run } = useMutation();
  const heading = useRef<HTMLHeadingElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const uid = useId();

  useEffect(() => {
    heading.current?.focus();
  }, []);

  // Escape closes the panel (unless a field or dialog is handling it).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || confirmDelete) return;
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea, select, [role=menu], [role=dialog]")) return;
      router.push(boardUrl, { scroll: false });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [router, boardUrl, confirmDelete]);

  const save = (patch: UpdateTaskInput, onDone?: () => void) =>
    run(() => updateTaskAction(task.id, task.version, patch), onDone);

  const due = task.dueDate ? daysBetween(today, task.dueDate) : null;
  const message = result.conflict ? undefined : result.ok ? undefined : result.message;
  const fieldError = (name: string) => (result.ok ? undefined : result.fieldErrors?.[name]);

  return (
    <aside
      aria-labelledby={`${uid}-title`}
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-xl flex-col overflow-y-auto border-l bg-background shadow-2xl"
    >
      <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b bg-background px-5 py-3">
        <span className="font-mono text-sm text-muted-foreground">{task.ref}</span>
        <div className="flex items-center gap-1">
          {task.archivedAt ? (
            <span className="text-xs text-muted-foreground">Arquivado</span>
          ) : null}
          <Link
            href={boardUrl}
            scroll={false}
            aria-label="Fechar"
            className="inline-flex size-8 items-center justify-center rounded-lg hover:bg-muted"
          >
            <X aria-hidden className="size-4" />
          </Link>
        </div>
      </div>

      <div className="grid gap-6 p-5">
        {result.conflict ? (
          <p
            role="alert"
            className="rounded-md border border-orange-500/50 bg-orange-500/10 p-3 text-sm"
          >
            {result.message}
          </p>
        ) : null}
        {message ? (
          <p role="alert" className="text-sm text-destructive">
            {message}
          </p>
        ) : null}

        {task.project ? (
          <PlanDivergenceNotice
            task={task}
            pending={pending}
            onMove={(status) => save({ status })}
          />
        ) : null}
        {task.planRemovedAt ? (
          <p className="text-sm text-muted-foreground italic">
            Esta tarefa saiu do plano. O cartão continua aqui, com o histórico.
          </p>
        ) : null}

        {!task.project ? (
          <TriageControl taskId={task.id} version={task.version} projects={projects} />
        ) : null}

        <TitleEditor
          id={`${uid}-title`}
          headingRef={heading}
          title={task.title}
          fromPlan={task.source === "plan" && task.planRemovedAt === null}
          pending={pending}
          error={fieldError("title")}
          onSave={(title, done) => save({ title }, done)}
        />

        {agentPrompt ? <CopyPromptButton prompt={agentPrompt} /> : null}

        {ai && task.project ? (
          <div className="flex flex-wrap items-start gap-3" aria-label="Ações com IA" role="group">
            <AiActionButton
              action="split"
              targetId={task.id}
              projectKey={task.project.key}
              disabledReason={ai.split}
            />
            <AiActionButton
              action="criteria"
              targetId={task.id}
              projectKey={task.project.key}
              disabledReason={ai.criteria}
            />
          </div>
        ) : null}

        <dl className="grid grid-cols-[7rem_1fr] items-center gap-x-4 gap-y-3 text-sm">
          {task.project ? (
            <>
              <dt>
                <Label htmlFor={`${uid}-status`}>Status</Label>
              </dt>
              <dd>
                <select
                  id={`${uid}-status`}
                  className={selectClass}
                  value={task.status}
                  disabled={pending}
                  onChange={(e) => save({ status: e.target.value as TaskDetail["status"] })}
                >
                  {TASK_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {STATUS_LABELS[s]}
                    </option>
                  ))}
                </select>
                {task.column ? (
                  <p className="mt-1 text-xs text-muted-foreground">Coluna: {task.column.name}</p>
                ) : null}
              </dd>
            </>
          ) : null}
          {task.assignee ? (
            <>
              <dt className="text-sm leading-none font-medium">Responsável</dt>
              <dd className="min-w-0 truncate">
                {task.assignee.name}
                {task.assignee.type === "agent" ? (
                  <span className="text-muted-foreground"> (agente)</span>
                ) : null}
              </dd>
            </>
          ) : null}
          <dt>
            <Label htmlFor={`${uid}-priority`}>Prioridade</Label>
          </dt>
          <dd>
            <select
              id={`${uid}-priority`}
              className={selectClass}
              value={task.priority}
              disabled={pending}
              onChange={(e) => save({ priority: e.target.value as TaskDetail["priority"] })}
            >
              {TASK_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </option>
              ))}
            </select>
          </dd>
          <dt>
            <Label htmlFor={`${uid}-due`}>Prazo</Label>
          </dt>
          <dd className="flex items-center gap-2">
            <DueDateInput
              key={task.dueDate ?? ""}
              id={`${uid}-due`}
              value={task.dueDate}
              invalid={!!fieldError("dueDate")}
              onSave={(dueDate) => save({ dueDate })}
            />
            {due !== null && due < 0 ? (
              <span className="text-xs font-medium text-destructive">Atrasado</span>
            ) : due !== null && due <= 3 ? (
              <span className="text-xs text-orange-700 dark:text-orange-300">Vence em breve</span>
            ) : null}
          </dd>
        </dl>

        <BlockedEditor
          blocked={task.blocked}
          reason={task.blockedReason}
          pending={pending}
          error={fieldError("blockedReason")}
          onSave={(blocked, blockedReason, done) => save({ blocked, blockedReason }, done)}
        />

        {task.project ? (
          <LabelsEditor
            labels={task.labels.map((l) => l.name)}
            suggestions={projectLabels}
            pending={pending}
            onSave={(labels) => save({ labels })}
          />
        ) : null}

        {plan && task.planRef ? <PlanContent task={task} plan={plan} today={today} /> : null}

        <GitHubLinks links={task.links} />

        {review ? (
          <CriteriaReview taskId={task.id} blocker={review.blocker} reviews={review.reviews} />
        ) : null}

        {task.project ? (
          <DependenciesEditor taskId={task.id} dependencies={task.dependencies} />
        ) : null}

        <DescriptionEditor
          value={task.descriptionMd}
          pending={pending}
          error={fieldError("descriptionMd")}
          onSave={(descriptionMd, done) => save({ descriptionMd }, done)}
        />

        <ChecklistEditor taskId={task.id} items={task.checklist} />

        <Comments taskId={task.id} comments={comments} />

        {agentSessions ? (
          <section aria-labelledby={`${uid}-sessions`} className="grid gap-3">
            <h3 id={`${uid}-sessions`} className="text-sm font-medium">
              Sessões de agente
            </h3>
            {agentSessions}
          </section>
        ) : null}

        <section aria-labelledby={`${uid}-history`} className="grid gap-3">
          <h3 id={`${uid}-history`} className="text-sm font-medium">
            Histórico
          </h3>
          {history}
        </section>

        <div className="flex flex-wrap gap-2 border-t pt-4">
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() =>
              run(() => setTaskArchivedAction(task.id, task.version, task.archivedAt === null))
            }
          >
            {task.archivedAt ? <ArchiveRestore aria-hidden /> : <Archive aria-hidden />}
            {task.archivedAt ? "Desarquivar" : "Arquivar"}
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={pending}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 aria-hidden />
            Excluir
          </Button>
        </div>
      </div>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir {task.ref}?</AlertDialogTitle>
            <AlertDialogDescription>
              É definitivo: o cartão, o checklist e as etiquetas dele somem. O número não volta a
              ser usado. Para só tirar do quadro, arquive.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmDelete(false);
                run(() => deleteTaskAction(task.id, task.version, task.project?.key ?? ""));
              }}
            >
              Excluir definitivamente
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}

function TitleEditor({
  id,
  headingRef,
  title,
  fromPlan,
  pending,
  error,
  onSave,
}: {
  id: string;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  title: string;
  /** The brain owns the title: no editing here (the service refuses it too). */
  fromPlan: boolean;
  pending: boolean;
  error?: string;
  onSave: (title: string, done: () => void) => void;
}) {
  const [editing, setEditing] = useState(false);
  // The title the edit started from. If the saved one changes meanwhile (a conflict re-read), the
  // editor closes, so the new title is seen before anything overwrites it.
  const [base, setBase] = useState(title);
  if (editing && title !== base) {
    setBase(title);
    setEditing(false);
  }
  if (!editing) {
    return (
      <div className="flex items-start gap-2">
        <h2
          id={id}
          ref={headingRef}
          tabIndex={-1}
          className="flex-1 text-xl leading-snug font-semibold break-words outline-none"
        >
          {title}
        </h2>
        {fromPlan ? null : (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setBase(title);
              setEditing(true);
            }}
          >
            Editar título
          </Button>
        )}
      </div>
    );
  }
  return (
    <form
      className="grid gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        const value = new FormData(e.currentTarget).get("title") as string;
        // Stays open until saved, so a refused title keeps the text and shows why.
        if (value.trim() && value.trim() !== title) onSave(value, () => setEditing(false));
        else setEditing(false);
      }}
    >
      <h2 id={id} className="sr-only">
        {title}
      </h2>
      <Input
        name="title"
        aria-label="Título"
        defaultValue={title}
        maxLength={200}
        autoFocus
        disabled={pending}
        aria-invalid={!!error}
        className="text-base font-semibold"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setEditing(false);
          }
        }}
      />
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </form>
  );
}

function BlockedEditor({
  blocked,
  reason,
  pending,
  error,
  onSave,
}: {
  blocked: boolean;
  reason: string | null;
  pending: boolean;
  error?: string;
  onSave: (blocked: boolean, reason: string | null, done?: () => void) => void;
}) {
  const [asking, setAsking] = useState(false);
  const uid = useId();
  if (blocked) {
    return (
      <div className="flex items-start justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
        <div>
          <p className="font-medium text-destructive">Bloqueado</p>
          <p className="text-muted-foreground">{reason}</p>
        </div>
        <Button variant="outline" size="sm" disabled={pending} onClick={() => onSave(false, null)}>
          Desbloquear
        </Button>
      </div>
    );
  }
  if (!asking) {
    return (
      <div>
        <Button variant="outline" size="sm" disabled={pending} onClick={() => setAsking(true)}>
          Marcar como bloqueado
        </Button>
      </div>
    );
  }
  return (
    <form
      className="grid gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        const value = (new FormData(e.currentTarget).get("reason") as string).trim();
        if (value) onSave(true, value, () => setAsking(false));
      }}
    >
      <Label htmlFor={`${uid}-reason`}>Por que está bloqueado?</Label>
      <Input
        id={`${uid}-reason`}
        name="reason"
        maxLength={500}
        required
        autoFocus
        aria-invalid={!!error}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setAsking(false);
          }
        }}
      />
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending}>
          Bloquear
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => setAsking(false)}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}

/**
 * The due date, saved when the field is left (or on Enter), not on every change: while typing,
 * the browser reports each partial date ("0002-12-21" after the first digit of the year).
 */
function DueDateInput({
  id,
  value,
  invalid,
  onSave,
}: {
  id: string;
  value: string | null;
  invalid: boolean;
  onSave: (value: string | null) => void;
}) {
  const [draft, setDraft] = useState(value ?? "");
  const commit = () => {
    // An incomplete date reads as "" (invalid); a cleared field is also "", but then valid.
    if (draft === (value ?? "")) return;
    onSave(draft || null);
  };
  return (
    <Input
      id={id}
      type="date"
      className="w-44"
      value={draft}
      aria-invalid={invalid}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={(e) => {
        if (e.currentTarget.validity.badInput) return;
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.currentTarget.validity.badInput) commit();
      }}
    />
  );
}

/** An Inbox card: pick a project, and it gets its KEY-N there (RF-11). Opens it on its board. */
function TriageControl({
  taskId,
  version,
  projects,
}: {
  taskId: string;
  version: number;
  projects: CaptureProject[];
}) {
  const router = useRouter();
  const uid = useId();
  const [projectId, setProjectId] = useState("");
  const [message, setMessage] = useState<string>();
  const [pending, startTransition] = useTransition();
  return (
    <form
      className="grid gap-2 rounded-md border bg-muted/40 p-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (!projectId) return;
        startTransition(async () => {
          const result = await triageTaskAction(taskId, version, projectId);
          if (result.ok && result.href) router.push(result.href, { scroll: false });
          else {
            setMessage(result.message);
            router.refresh();
          }
        });
      }}
    >
      <Label htmlFor={`${uid}-project`}>Na Inbox. Mover para o projeto:</Label>
      <div className="flex gap-2">
        <select
          id={`${uid}-project`}
          className={selectClass}
          value={projectId}
          disabled={pending}
          onChange={(e) => setProjectId(e.target.value)}
        >
          <option value="">Escolha um projeto</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.key} · {p.name}
            </option>
          ))}
        </select>
        <Button type="submit" size="sm" disabled={pending || !projectId}>
          Mover
        </Button>
      </div>
      {message ? (
        <p role="alert" className="text-destructive">
          {message}
        </p>
      ) : null}
    </form>
  );
}
