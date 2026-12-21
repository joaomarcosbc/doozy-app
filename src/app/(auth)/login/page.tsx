import type { Metadata } from "next";
import { Suspense } from "react";

import { GithubIcon } from "@/components/auth/github-icon";
import { LoginError } from "@/components/auth/login-error";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import { Button } from "@/components/ui/button";
import { signInWithGithub } from "@/server/auth/actions";

export const metadata: Metadata = { title: "Entrar" };

export default function LoginPage() {
  return (
    <div className="flex flex-1 flex-col">
      <header className="flex justify-end px-6 py-3">
        <ThemeToggle />
      </header>
      <main className="flex flex-1 items-center justify-center p-6">
        <div className="flex w-full max-w-sm flex-col gap-6">
          <div className="flex flex-col gap-1 text-center">
            <h1 className="text-3xl font-semibold tracking-tight">Doozy</h1>
            <p className="text-muted-foreground">Seus projetos, num quadro só.</p>
          </div>
          <Suspense>
            <LoginError />
          </Suspense>
          <form action={signInWithGithub}>
            <Button type="submit" size="lg" className="w-full">
              <GithubIcon />
              Entrar com GitHub
            </Button>
          </form>
        </div>
      </main>
    </div>
  );
}
