"use client";

import {
  closestCenter,
  DndContext,
  DragOverlay,
  getFirstCollision,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  rectIntersection,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
  type Active,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Over,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useMemo, useRef, useState, useTransition } from "react";

import { moveTaskAction } from "@/app/(app)/task-actions";
import { AddCardForm } from "@/components/board/add-card-form";
import { ColumnHeader } from "@/components/board/column-header";
import { TaskCard } from "@/components/board/task-card";
import { NO_PHASE, PHASE_PARAM, LANES_PARAM } from "@/lib/board-view";
import type { Board, BoardEpic, TaskCardSummary } from "@/server/services/board";

type Column = Board["columns"][number];
type Lists = Record<string, TaskCardSummary[]>;

const toLists = (columns: Column[]): Lists =>
  Object.fromEntries(columns.map((c) => [c.id, c.tasks]));

/**
 * The board, as the URL asks (T2.6): every card, the cards of one phase (`?fase=FASE 2`, or
 * `sem-fase`), or one lane per phase (`?raias=fase`). Filtering happens here, on the client: the
 * board is a layout, which never sees the search params.
 */
export function BoardColumns({
  projectId,
  projectKey,
  columns,
  epics,
  today,
}: {
  projectId: string;
  projectKey: string;
  columns: Column[];
  epics: BoardEpic[];
  today: string;
}) {
  const params = useSearchParams();
  const asked = params.get(PHASE_PARAM);
  // A phase the plan no longer has (or a typo) filters nothing, like the select shows.
  const phase =
    asked !== null && (asked === NO_PHASE || epics.some((e) => e.planRef === asked)) ? asked : null;
  const lanes = params.get(LANES_PARAM) === "fase" && epics.length > 0;
  // Opening a card keeps the view: the board is a layout, and the card's URL is its own.
  const query = params.toString() ? `?${params.toString()}` : "";

  // Memoized: the grid takes a new `columns` as new server data and resets its lists.
  const groups = useMemo(() => {
    const only = (pick: (t: TaskCardSummary) => boolean) =>
      columns.map((c) => ({ ...c, tasks: c.tasks.filter(pick) }));
    const epicOf = new Map(epics.map((e) => [e.planRef, e.id]));
    const chosen = phase === null ? null : phase === NO_PHASE ? null : (epicOf.get(phase) ?? "");
    const inPhase = (t: TaskCardSummary) =>
      phase === null || (phase === NO_PHASE ? t.epicId === null : t.epicId === chosen);
    if (!lanes) return [{ key: "all", title: null, columns: only(inPhase) }];
    const all = [
      ...epics.map((e) => ({ key: e.id, title: e.title, epicId: e.id as string | null })),
      { key: "none", title: "Sem fase", epicId: null },
    ];
    return all
      .map((g) => ({
        key: g.key,
        title: g.title,
        columns: only((t) => inPhase(t) && t.epicId === g.epicId),
      }))
      .filter((g) => g.columns.some((c) => c.tasks.length > 0));
  }, [columns, epics, phase, lanes]);

  if (!lanes) {
    return (
      <BoardGrid
        projectId={projectId}
        projectKey={projectKey}
        columns={groups[0].columns}
        today={today}
        query={query}
        filtered={phase !== null}
      />
    );
  }
  return (
    <div className="flex flex-col gap-6">
      {groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhum cartão nesta fase.</p>
      ) : null}
      {groups.map((g) => (
        <section key={g.key} aria-label={`Raia ${g.title}`} className="grid gap-2">
          <h2 className="sticky left-0 w-fit text-sm font-medium">{g.title}</h2>
          <BoardGrid
            projectId={projectId}
            projectKey={projectKey}
            columns={g.columns}
            today={today}
            query={query}
            filtered
            lane={{ key: g.key, title: g.title ?? "" }}
          />
        </section>
      ))}
    </div>
  );
}

/**
 * The board's columns with drag and drop (RF-05, PRD 5.2): mouse, touch and keyboard (Space to
 * pick up, arrows to move, Space to drop, Escape to cancel). The move shows at once and is undone
 * if the server refuses it. In a lane, cards move only within it (the phase comes from the plan),
 * and the columns have a plain header: renaming and adding live on the ungrouped board.
 */
function BoardGrid({
  projectId,
  projectKey,
  columns,
  today,
  query,
  filtered,
  lane,
}: {
  projectId: string;
  projectKey: string;
  columns: Column[];
  today: string;
  /** The board's search params, kept on card links. */
  query: string;
  /** Showing part of the board: new cards would land outside it, so no "Adicionar cartão". */
  filtered: boolean;
  lane?: { key: string; title: string };
}) {
  const router = useRouter();
  const [lists, setLists] = useState<Lists>(() => toLists(columns));
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [, startTransition] = useTransition();
  // Lists as they were when the drag started, to undo a cancelled or refused move.
  const snapshot = useRef<Lists | null>(null);
  // This board's root: a hidden copy of the page (Next keeps visited pages mounted) has the same
  // cards, so lookups stay inside it.
  const root = useRef<HTMLOListElement>(null);
  // Moves sent and not answered yet: server data that arrives meanwhile may not include them.
  const [saving, setSaving] = useState(0);

  // New data from the server (after any save, here or elsewhere) replaces the local lists, except
  // in the middle of a drag or while a move is being saved (the data may predate it; the latest
  // is taken once every move has been answered).
  const [syncedColumns, setSyncedColumns] = useState(columns);
  if (columns !== syncedColumns && activeId === null && saving === 0) {
    setSyncedColumns(columns);
    setLists(toLists(columns));
  }

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      // Enter still opens the card; Space picks it up.
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] },
    }),
  );

  const columnById = new Map(columns.map((c) => [c.id, c]));
  const containerOf = (id: UniqueIdentifier, from: Lists = lists): string | undefined => {
    const key = String(id);
    if (key in from) return key;
    return Object.keys(from).find((c) => from[c].some((t) => t.id === key));
  };
  const cardById = (id: UniqueIdentifier) =>
    Object.values(lists)
      .flat()
      .find((t) => t.id === String(id));
  const ref = (id: UniqueIdentifier) => {
    const card = cardById(id);
    return card ? `${projectKey}-${card.number}` : "Cartão";
  };
  // "A fazer, posição 2 de 3", from the drop target's own data (the lists may be a step behind).
  const where = (target: Active | Over | null) => {
    if (!target) return "";
    const sortable = target.data.current?.sortable as
      { containerId: UniqueIdentifier; index: number; items: UniqueIdentifier[] } | undefined;
    const columnId = sortable ? containerOf(target.id) : String(target.id);
    const name = (columnId && columnById.get(columnId)?.name) ?? "";
    return sortable ? `${name}, posição ${sortable.index + 1} de ${sortable.items.length}` : name;
  };

  const announcements: Announcements = {
    onDragStart: ({ active }) => `${ref(active.id)} pego em ${where(active)}.`,
    onDragOver: ({ active, over }) => (over ? `${ref(active.id)} em ${where(over)}.` : undefined),
    onDragEnd: ({ active, over }) =>
      over ? `${ref(active.id)} solto em ${where(over)}.` : `${ref(active.id)} solto.`,
    onDragCancel: ({ active }) => `Movimento cancelado. ${ref(active.id)} voltou ao lugar.`,
  };

  // What's under the card: the pointer's target (or, for the keyboard and touch, the box it
  // overlaps most). Over a column that has cards, the nearest of its cards instead, so a column
  // only "wins" when it's empty (dnd-kit's multiple-containers recipe).
  const collisions: CollisionDetection = (args) => {
    const pointer = pointerWithin(args);
    const hits = pointer.length > 0 ? pointer : rectIntersection(args);
    let overId = getFirstCollision(hits, "id");
    if (overId == null) return [];
    const inColumn = lists[String(overId)];
    if (inColumn && inColumn.length > 0) {
      const ids = new Set(inColumn.map((t) => t.id));
      overId =
        closestCenter({
          ...args,
          droppableContainers: args.droppableContainers.filter((c) => ids.has(String(c.id))),
        })[0]?.id ?? overId;
    }
    return [{ id: overId }];
  };

  function onDragStart({ active }: DragStartEvent) {
    snapshot.current = lists;
    setActiveId(String(active.id));
    setError(undefined);
  }

  // Crossing into another column moves the card there right away, so the target list makes room.
  function onDragOver({ active, over }: DragOverEvent) {
    if (!over) return;
    const from = containerOf(active.id);
    const to = containerOf(over.id);
    if (!from || !to || from === to) return;
    // Past the middle of the card it's over, it goes after it (the empty end of a column, say).
    const box = active.rect.current.translated;
    const below = !!box && isBelow(box, over.rect);
    setLists((current) => {
      const source = current[from];
      const target = current[to];
      const card = source.find((t) => t.id === String(active.id));
      if (!card) return current;
      const overIndex = target.findIndex((t) => t.id === String(over.id));
      const index = overIndex >= 0 ? overIndex + (below ? 1 : 0) : target.length;
      const status = columnById.get(to)!.status;
      return {
        ...current,
        [from]: source.filter((t) => t.id !== card.id),
        [to]: [...target.slice(0, index), { ...card, status }, ...target.slice(index)],
      };
    });
  }

  function onDragEnd({ active, over }: DragEndEvent) {
    const before = snapshot.current;
    snapshot.current = null;
    setActiveId(null);
    const column = containerOf(active.id);
    if (!over || !column || !before) {
      if (before) setLists(before);
      return;
    }
    const original = containerOf(active.id, before);
    let list: TaskCardSummary[] = lists[column];
    // The card lands where the preview shows it: the column's cards in the order they're drawn
    // now, its faded placeholder included (dnd-kit's own indexes can lag behind the screen).
    const drawnTop = (id: string) =>
      root.current?.querySelector(`[data-card-id="${id}"]`)?.getBoundingClientRect().top;
    const tops = new Map(list.map((t) => [t.id, drawnTop(t.id)]));
    if ([...tops.values()].every((top) => top !== undefined)) {
      list = [...list].sort((x, y) => tops.get(x.id)! - tops.get(y.id)!);
    }
    setLists({ ...lists, [column]: list });

    const index = list.findIndex((t) => t.id === String(active.id));
    const originalIndex = before[original!].findIndex((t) => t.id === String(active.id));
    if (original === column && originalIndex === index) return; // dropped where it was

    const undo = (message: string, reload: boolean) => {
      setLists(before);
      setError(message);
      // Only when the server answered: offline, a refresh would fall back to a full page load.
      if (reload) router.refresh();
    };
    setSaving((n) => n + 1);
    startTransition(async () => {
      try {
        const result = await moveTaskAction(
          String(active.id),
          column,
          list[index - 1]?.id ?? null,
          list[index + 1]?.id ?? null,
        );
        if (!result.ok) undo(result.message ?? "Não foi possível mover o cartão.", true);
      } catch {
        // Network down, a new deploy, a server error: the board stays, the card goes back.
        undo("Não foi possível mover o cartão. Confira a conexão e tente de novo.", false);
      } finally {
        setSaving((n) => n - 1);
      }
    });
  }

  function onDragCancel() {
    if (snapshot.current) setLists(snapshot.current);
    snapshot.current = null;
    setActiveId(null);
  }

  const active = activeId ? cardById(activeId) : undefined;
  const columnIds = columns.map((c) => c.id);

  return (
    <>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <DndContext
        id={`board-${projectId}${lane ? `-${lane.key}` : ""}`}
        sensors={sensors}
        collisionDetection={collisions}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={onDragCancel}
        accessibility={{
          announcements,
          screenReaderInstructions: {
            draggable:
              "Para mover o cartão, aperte Espaço. Use as setas para levar a outra posição ou coluna e Espaço de novo para soltar. Esc cancela. Enter abre o cartão.",
          },
        }}
      >
        {/* `data-dragging` tells global shortcuts (quick capture) that keys belong to the drag. */}
        <ol
          ref={root}
          aria-label={lane ? `Quadro, ${lane.title}` : "Quadro"}
          data-dragging={activeId ? "" : undefined}
          className="flex gap-3"
        >
          {columns.map((column) => (
            <BoardColumn
              key={column.id}
              column={column}
              cards={lists[column.id] ?? []}
              projectId={projectId}
              projectKey={projectKey}
              columnIds={columnIds}
              today={today}
              inLane={!!lane}
              filtered={filtered}
              query={query}
            />
          ))}
        </ol>
        {/* No drop animation: the card is already in place, and picking another one up during the animation
            would measure the board mid-flight. */}
        <DragOverlay dropAnimation={null}>
          {active ? (
            // Not rotated: the keyboard finds the next spot from this box's edges.
            <div className="cursor-grabbing rounded-lg shadow-lg">
              <TaskCard task={active} projectKey={projectKey} today={today} />
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </>
  );
}

/** The dragged card's middle is past the middle of the card under it. */
function isBelow(box: { top: number; height: number }, under: { top: number; height: number }) {
  return box.top + box.height / 2 > under.top + under.height / 2;
}

function BoardColumn({
  column,
  cards,
  projectId,
  projectKey,
  columnIds,
  today,
  inLane,
  filtered,
  query,
}: {
  column: Column;
  cards: TaskCardSummary[];
  projectId: string;
  projectKey: string;
  columnIds: string[];
  today: string;
  inLane: boolean;
  filtered: boolean;
  query: string;
}) {
  // The column is a drop target too, so an empty one can receive a card (see `collisions`).
  const { setNodeRef, isOver } = useDroppable({ id: column.id });
  return (
    // The whole column takes a drop, down to the bottom of the board, not just its list.
    <li
      ref={setNodeRef}
      data-testid="column"
      aria-label={column.name}
      className="flex w-72 shrink-0 flex-col gap-3 rounded-lg bg-muted/40 p-3"
    >
      {inLane ? (
        <h3 className="flex items-center gap-2 text-sm font-medium">
          {column.name}
          <span className="text-xs text-muted-foreground tabular-nums">{cards.length}</span>
        </h3>
      ) : (
        <ColumnHeader
          key={`${column.id}:${column.version}:${column.position}`}
          column={column}
          count={cards.length}
          projectId={projectId}
          columnIds={columnIds}
        />
      )}
      <SortableContext items={cards.map((t) => t.id)} strategy={verticalListSortingStrategy}>
        <ul
          className={`grid min-h-16 content-start gap-2 rounded-md ${isOver && cards.length === 0 ? "bg-muted" : ""}`}
        >
          {cards.length === 0 ? (
            <li className="rounded-md border border-dashed p-3 text-center text-xs text-muted-foreground">
              Vazia
            </li>
          ) : (
            cards.map((task) => (
              <SortableCard
                key={task.id}
                task={task}
                projectKey={projectKey}
                today={today}
                query={query}
              />
            ))
          )}
        </ul>
      </SortableContext>
      {filtered ? null : (
        <AddCardForm projectId={projectId} columnId={column.id} columnName={column.name} />
      )}
    </li>
  );
}

function SortableCard({
  task,
  projectKey,
  today,
  query,
}: {
  task: TaskCardSummary;
  projectKey: string;
  today: string;
  query: string;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: task.id, attributes: { roleDescription: "cartão arrastável" } });
  return (
    // The whole card drags with the mouse or a long touch; the keyboard picks it up from the link.
    <li
      ref={setNodeRef}
      data-card-id={task.id}
      {...listeners}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={isDragging ? "opacity-40" : undefined}
    >
      <Link
        ref={setActivatorNodeRef}
        href={`/projects/${projectKey}/tasks/${task.number}${query}`}
        scroll={false}
        draggable={false}
        aria-roledescription={attributes["aria-roledescription"]}
        aria-describedby={attributes["aria-describedby"]}
        className="block rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <TaskCard task={task} projectKey={projectKey} today={today} />
      </Link>
    </li>
  );
}
