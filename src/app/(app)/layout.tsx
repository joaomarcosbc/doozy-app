import { Newspaper, UserRoundCheck } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";

import { OfflineBanner } from "@/components/layout/pwa";
import { Shortcuts } from "@/components/layout/shortcuts";
import { UserMenu } from "@/components/layout/user-menu";
import { QuickCapture } from "@/components/tasks/quick-capture";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import { getCurrentUser, requireUser } from "@/server/auth";
import { userActor } from "@/server/auth/actor";
import { getDb } from "@/server/db/client";
import { listProjects } from "@/server/services/projects";

/** Renders its children only for João; anyone else is sent to /login. */
async function RequireUser({ children }: { children: React.ReactNode }) {
  await requireUser();
  return children;
}

/**
 * Quick capture (`c`), with the active projects to pick from. Without a session it renders
 * nothing: `RequireUser` below is the one that redirects.
 */
async function Capture() {
  const user = await getCurrentUser();
  if (!user) return null;
  const projects = await listProjects({ db: getDb(), actor: userActor(user) });
  return <QuickCapture projects={projects.map(({ id, key, name }) => ({ id, key, name }))} />;
}

export default function AppLayout({ children }: LayoutProps<"/">) {
  return (
    <div className="flex flex-1 flex-col">
      <OfflineBanner />
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-4 py-2 sm:px-6">
        <nav aria-label="Principal" className="flex items-center gap-4 sm:gap-5">
          <Link href="/today" className="font-semibold tracking-tight">
            Doozy
          </Link>
          <Link href="/today" className="text-sm text-muted-foreground hover:text-foreground">
            Hoje
          </Link>
          <Link href="/inbox" className="text-sm text-muted-foreground hover:text-foreground">
            Inbox
          </Link>
          <Link href="/projects" className="text-sm text-muted-foreground hover:text-foreground">
            Projetos
          </Link>
          {/* Icon only below sm: the header has to fit a 375 px phone. */}
          <Link
            href="/me"
            title="Precisa de mim"
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
          >
            <UserRoundCheck aria-hidden className="size-4 sm:hidden" />
            <span className="max-sm:sr-only">Precisa de mim</span>
          </Link>
          <Link
            href="/digests"
            title="Resumos semanais"
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
          >
            <Newspaper aria-hidden className="size-4 sm:hidden" />
            <span className="max-sm:sr-only">Resumos</span>
          </Link>
        </nav>
        <div className="flex items-center gap-1">
          <Shortcuts />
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
