import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { formatDate } from "@/lib/dates";
import { TODAY_REASON_LABELS } from "@/lib/labels";
import { userServiceContext } from "@/server/auth/service-context";
import { getToday, type TodayCounts, type TodayReason } from "@/server/services/today";

export const metadata: Metadata = { title: "Hoje" };

const REASON_STYLES: Record<TodayReason, string> = {
  overdue: "border-destructive/40 bg-destructive/10 text-destructive",
  due_soon: "border-orange-500/40 bg-orange-500/10 text-orange-700 dark:text-orange-300",
  blocked: "border-destructive/40 text-destructive",
  in_progress: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  inbox: "border-border text-muted-foreground",
};
const ORDER: TodayReason[] = ["overdue", "due_soon", "blocked", "in_progress", "inbox"];

/** Hoje (RF-12): what needs attention today, across projects. */
export default function TodayPage() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 p-6">
      <h1 className="text-2xl font-semibold tracking-tight">Hoje</h1>
      <Suspense fallback={<p className="text-sm text-muted-foreground">Carregando…</p>}>
        <Today />
      </Suspense>
    </main>
  );
}

function Counts({ counts, label }: { counts: TodayCounts; label: string }) {
  const shown = ORDER.filter((r) => counts[r] > 0);
  if (shown.length === 0) return null;
  return (
    <ul aria-label={label} className="flex flex-wrap gap-2 text-xs">
      {shown.map((reason) => (
        <li key={reason} className={`rounded-full border px-2 py-0.5 ${REASON_STYLES[reason]}`}>
          {TODAY_REASON_LABELS[reason]}: <span className="tabular-nums">{counts[reason]}</span>
        </li>
      ))}
    </ul>
  );
}

async function Today() {
  const svc = await userServiceContext();
  const { today, groups, counts } = await getToday(svc);
  if (groups.length === 0) {
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        Nada pedindo atenção hoje: nada em andamento, bloqueado, vencendo ou na Inbox.
      </p>
    );
  }
  return (
    <>
      <Counts counts={counts} label="Resumo" />
      {groups.map((group) => {
        const name = group.project ? group.project.name : "Inbox";
        const id = `today-${group.project?.key ?? "inbox"}`;
        return (
          <section key={id} aria-labelledby={id} className="grid gap-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id={id} className="text-lg font-medium">
                {group.project?.icon ? <span aria-hidden>{group.project.icon} </span> : null}
                {name}
                {group.project ? (
                  <span className="ml-2 font-mono text-sm text-muted-foreground">
                    {group.project.key}
                  </span>
                ) : null}
              </h2>
              <Counts counts={group.counts} label={`Contagens de ${name}`} />
            </div>
            <ul className="grid gap-1.5">
              {group.items.map((item) => (
                <li key={item.id}>
                  <Link
                    href={item.href}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-card px-3 py-2 text-sm hover:bg-muted/50"
                  >
                    <span className="font-mono text-xs text-muted-foreground">{item.ref}</span>
                    <span className="min-w-0 flex-1 font-medium break-words">{item.title}</span>
                    {item.dueDate ? (
                      <span className="text-xs text-muted-foreground">
                        {formatDate(item.dueDate, today)}
                      </span>
                    ) : null}
                    <span className="flex gap-1">
                      {ORDER.filter(
                        // Inside the Inbox group, "Inbox" goes without saying.
                        (r) =>
                          item.reasons.includes(r) && !(r === "inbox" && group.project === null),
                      ).map((reason) => (
                        <span
                          key={reason}
                          className={`rounded-full border px-1.5 py-0.5 text-[11px] ${REASON_STYLES[reason]}`}
                        >
                          {TODAY_REASON_LABELS[reason]}
                        </span>
                      ))}
                    </span>
                    {item.blocked && item.blockedReason ? (
                      <span className="w-full text-xs text-muted-foreground">
                        Bloqueado: {item.blockedReason}
                      </span>
                    ) : null}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}
