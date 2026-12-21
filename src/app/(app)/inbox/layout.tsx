import { Suspense } from "react";

import { InboxList } from "@/components/tasks/inbox-list";
import { todayISO } from "@/lib/dates";
import { userServiceContext } from "@/server/auth/service-context";
import { listProjects } from "@/server/services/projects";
import { listInbox } from "@/server/services/tasks";

/** The Inbox (RF-11). `children` is the open card's panel, if any (inbox/[n]). */
export default function InboxLayout({ children }: LayoutProps<"/inbox">) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 p-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Inbox</h1>
        <p className="text-sm text-muted-foreground">
          Cartões sem projeto. Aperte <kbd className="rounded border px-1 font-mono">c</kbd> em
          qualquer tela para capturar; aqui você manda cada um para um projeto.
        </p>
      </div>
      <Suspense fallback={<p className="text-sm text-muted-foreground">Carregando…</p>}>
        <Inbox />
      </Suspense>
      {children}
    </main>
  );
}

async function Inbox() {
  const svc = await userServiceContext();
  const [items, projects] = await Promise.all([listInbox(svc), listProjects(svc)]);
  return (
    <InboxList
      items={items}
      projects={projects.map(({ id, key, name }) => ({ id, key, name }))}
      today={todayISO()}
    />
  );
}
