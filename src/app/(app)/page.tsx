import type { Metadata } from "next";

export const metadata: Metadata = { title: "Hoje" };

export default function TodayPage() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">Hoje</h1>
      <p className="text-muted-foreground">Nada por aqui ainda.</p>
    </main>
  );
}
