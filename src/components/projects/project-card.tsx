import Link from "next/link";

import { TASK_STATUSES } from "@/lib/domain";
import { STATUS_LABELS } from "@/lib/labels";
import type { ProjectSummary } from "@/server/services/projects";

const relative = new Intl.RelativeTimeFormat("pt-BR", { numeric: "auto" });
const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

/** "há 3 dias", "agora". Rendered on the server, per request. */
export function timeAgo(date: Date, now = new Date()): string {
  const seconds = (date.getTime() - now.getTime()) / 1000;
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return "agora";
}

export function ProjectCard({ project }: { project: ProjectSummary }) {
  const total = TASK_STATUSES.reduce((sum, s) => sum + project.counts[s], 0);
  return (
    <Link
      href={`/projects/${project.key}`}
      className="flex h-full flex-col gap-3 rounded-lg border border-l-4 p-4 transition-colors outline-none hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50"
      style={{ borderLeftColor: project.color ?? undefined }}
    >
      <div className="flex items-start gap-2">
        {project.icon ? (
          <span aria-hidden className="text-xl leading-none">
            {project.icon}
          </span>
        ) : null}
        <div className="min-w-0">
          <h2 className="truncate font-medium">{project.name}</h2>
          <p className="font-mono text-xs text-muted-foreground">{project.key}</p>
        </div>
      </div>
      <dl className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {TASK_STATUSES.map((status) => (
          <div key={status} className="flex gap-1">
            <dt>{STATUS_LABELS[status]}</dt>
            <dd className="font-medium text-foreground tabular-nums">{project.counts[status]}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-auto text-xs text-muted-foreground">
        {total === 1 ? "1 cartão" : `${total} cartões`}
        {project.lastActivityAt ? ` · atividade ${timeAgo(project.lastActivityAt)}` : null}
      </p>
    </Link>
  );
}
