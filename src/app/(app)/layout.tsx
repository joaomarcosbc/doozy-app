import Link from "next/link";
import { Suspense } from "react";

import { UserMenu } from "@/components/layout/user-menu";
import { QuickCapture } from "@/components/tasks/quick-capture";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import { requireUser } from "@/server/auth";
import { userServiceContext } from "@/server/auth/service-context";
import { listProjects } from "@/server/services/projects";

/** Renders its children only for João; anyone else is sent to /login. */
async function RequireUser({ children }: { children: React.ReactNode }) {
  await requireUser();
  return children;
}

/** Quick capture (`c`), with the active projects to pick from. */
async function Capture() {
  const svc = await userServiceContext();
  const projects = await listProjects(svc);
  return <QuickCapture projects={projects.map(({ id, key, name }) => ({ id, key, name }))} />;
}

export default function AppLayout({ children }: LayoutProps<"/">) {
  return (
    <div className="flex flex-1 flex-col">
      <header className="flex items-center justify-between border-b px-6 py-2">
        <nav aria-label="Principal" className="flex items-center gap-5">
          <Link href="/" className="font-semibold tracking-tight">
            Doozy
          </Link>
          <Link href="/" className="text-sm text-muted-foreground hover:text-foreground">
            Hoje
          </Link>
          <Link href="/inbox" className="text-sm text-muted-foreground hover:text-foreground">
            Inbox
          </Link>
          <Link href="/projects" className="text-sm text-muted-foreground hover:text-foreground">
            Projetos
          </Link>
        </nav>
        <div className="flex items-center gap-1">
          <Suspense>
            <Capture />
          </Suspense>
          <ThemeToggle />
          <Suspense>
            <UserMenu />
          </Suspense>
        </div>
      </header>
      <Suspense>
        <RequireUser>{children}</RequireUser>
      </Suspense>
    </div>
  );
}
