import { ThemeToggle } from "@/components/theme/theme-toggle";

export default function Home() {
  return (
    <div className="flex flex-1 flex-col">
      <header className="flex items-center justify-between border-b px-6 py-3">
        <span className="font-semibold tracking-tight">Doozy</span>
        <ThemeToggle />
      </header>
      <main className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <h1 className="text-3xl font-semibold tracking-tight">Doozy</h1>
        <p className="text-muted-foreground">Seus projetos, num quadro só.</p>
      </main>
    </div>
  );
}
