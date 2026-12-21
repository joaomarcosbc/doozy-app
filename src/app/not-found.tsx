import type { Metadata } from "next";
import Link from "next/link";

import { buttonVariants } from "@/components/ui/button";

export const metadata: Metadata = { title: "Não encontrado" };

export default function NotFound() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">Não encontrado</h1>
      <p className="text-muted-foreground">Essa página não existe ou foi removida.</p>
      <Link href="/today" className={buttonVariants({ variant: "outline" })}>
        Voltar para Hoje
      </Link>
    </main>
  );
}
