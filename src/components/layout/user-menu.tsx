import { GitBranch, KeyRound, LogOut, Sparkles } from "lucide-react";
import Link from "next/link";

import { Button, buttonVariants } from "@/components/ui/button";
import { getCurrentUser } from "@/server/auth";
import { signOut } from "@/server/auth/actions";

export async function UserMenu() {
  const user = await getCurrentUser();
  if (!user) return null;
  return (
    <div className="flex items-center gap-2">
      {user.avatarUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- tiny avatar, no optimization needed
        <img src={user.avatarUrl} alt="" className="size-6 rounded-full" />
      ) : null}
      <span className="hidden text-sm sm:inline">{user.name}</span>
      <Link href="/settings/github" className={buttonVariants({ variant: "ghost", size: "sm" })}>
        <GitBranch aria-hidden />
        <span className="sr-only sm:not-sr-only">GitHub</span>
      </Link>
      <Link href="/settings/tokens" className={buttonVariants({ variant: "ghost", size: "sm" })}>
        <KeyRound aria-hidden />
        <span className="sr-only sm:not-sr-only">Tokens</span>
      </Link>
      <Link href="/settings/ai" className={buttonVariants({ variant: "ghost", size: "sm" })}>
        <Sparkles aria-hidden />
        <span className="sr-only sm:not-sr-only">IA</span>
      </Link>
      <form action={signOut}>
        <Button type="submit" variant="ghost" size="sm">
          <LogOut aria-hidden />
          <span className="sr-only sm:not-sr-only">Sair</span>
        </Button>
      </form>
    </div>
  );
}
