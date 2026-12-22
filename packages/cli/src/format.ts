import type {
  PlanImport,
  Priority,
  Status,
  Task,
  TaskDetail,
  Today,
  TodayReason,
} from "./types.ts";

export const STATUS_LABELS: Record<Status, string> = {
  backlog: "Backlog",
  todo: "A fazer",
  in_progress: "Fazendo",
  review: "Revisão",
  done: "Feito",
};

const PRIORITY_LABELS: Record<Priority, string> = {
  urgent: "urgente",
  high: "alta",
  medium: "média",
  low: "baixa",
  none: "",
};

const REASON_LABELS: Record<TodayReason, string> = {
  overdue: "atrasado",
  due_soon: "vence em breve",
  blocked: "bloqueado",
  in_progress: "fazendo",
  inbox: "inbox",
};

/** `2026-12-22` → `22/12/2026`. */
export const date = (iso: string) => iso.split("-").reverse().join("/");

/** Lines in columns: each column as wide as its widest cell; the last one runs free. */
function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => [...r[i]].length))) ?? [];
  return rows
    .map((r) =>
      r
        .map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i])))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function flags(t: { priority: Priority; due_date: string | null; blocked: boolean }) {
  const out: string[] = [];
  if (t.blocked) out.push("bloqueado");
  if (PRIORITY_LABELS[t.priority]) out.push(PRIORITY_LABELS[t.priority]);
  if (t.due_date) out.push(`prazo ${date(t.due_date)}`);
  return out.length ? `  (${out.join(", ")})` : "";
}

export function taskList(tasks: Task[]): string {
  if (tasks.length === 0) return "Nenhum cartão.";
  return table(tasks.map((t) => [t.ref, STATUS_LABELS[t.status], `${t.title}${flags(t)}`]));
}

export function taskCreated(t: TaskDetail): string {
  const where = t.project
    ? `${t.project.name}, ${t.column?.name ?? STATUS_LABELS[t.status]}`
    : "Inbox";
  return `Criado ${t.ref} (${where}): ${t.title}\n${t.url}`;
}

export function taskMoved(t: TaskDetail): string {
  const column =
    t.column && t.column.name !== STATUS_LABELS[t.status] ? ` (coluna ${t.column.name})` : "";
  return `${t.ref} agora está em ${STATUS_LABELS[t.status]}${column}.`;
}

export function taskDetail(t: TaskDetail): string {
  const lines = [`${t.ref} — ${t.title}`];
  const where = t.project ? `Projeto: ${t.project.name} (${t.project.key})` : "Inbox";
  const column = t.column ? ` · Coluna: ${t.column.name}` : "";
  lines.push(`${where}${column} · Status: ${STATUS_LABELS[t.status]}`);
  const more: string[] = [];
  if (PRIORITY_LABELS[t.priority]) more.push(`Prioridade: ${PRIORITY_LABELS[t.priority]}`);
  if (t.due_date) more.push(`Prazo: ${date(t.due_date)}`);
  if (t.labels.length) more.push(`Etiquetas: ${t.labels.join(", ")}`);
  if (more.length) lines.push(more.join(" · "));
  if (t.blocked) lines.push(`Bloqueado${t.blocked_reason ? `: ${t.blocked_reason}` : ""}`);
  if (t.archived_at) lines.push("Arquivado");
  lines.push(t.url);
  if (t.description_md.trim()) lines.push("", t.description_md.trim());
  if (t.checklist.length) {
    const done = t.checklist.filter((i) => i.done).length;
    lines.push("", `Checklist (${done}/${t.checklist.length})`);
    for (const item of t.checklist) lines.push(`  [${item.done ? "x" : " "}] ${item.text}`);
  }
  return lines.join("\n");
}

export function today(t: Today): string {
  const counts = (Object.keys(REASON_LABELS) as TodayReason[])
    .filter((r) => t.counts[r] > 0)
    .map((r) => `${t.counts[r]} ${REASON_LABELS[r]}`);
  const lines = [`Hoje, ${date(t.today)}${counts.length ? ` — ${counts.join(", ")}` : ""}`];
  if (t.groups.length === 0) lines.push("", "Nada para hoje.");
  for (const g of t.groups) {
    lines.push("", g.project ? `${g.project.name} (${g.project.key})` : "Inbox");
    const rows = g.items.map((i) => {
      const why = i.reasons.filter((r) => r !== "inbox").map((r) => REASON_LABELS[r]);
      if (i.due_date && (i.reasons.includes("overdue") || i.reasons.includes("due_soon"))) {
        why.push(`prazo ${date(i.due_date)}`);
      }
      if (i.blocked_reason) why.push(i.blocked_reason);
      return [
        `  ${i.ref}`,
        STATUS_LABELS[i.status],
        `${i.title}${why.length ? `  (${why.join(", ")})` : ""}`,
      ];
    });
    lines.push(table(rows));
  }
  return lines.join("\n");
}

export function planImported(key: string, file: string, i: PlanImport): string {
  const counts = [`${i.created} criados`, `${i.updated} atualizados`, `${i.unchanged} sem mudança`];
  if (i.removed > 0) counts.push(`${i.removed} saíram do plano (os cartões ficam)`);
  const lines = [`${key}: plano importado de ${file}: ${counts.join(", ")}.`];
  for (const w of i.warnings) lines.push(`  aviso (linha ${w.line}): ${w.message}`);
  return lines.join("\n");
}
