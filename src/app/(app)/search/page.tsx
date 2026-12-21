import type { Metadata } from "next";
import Form from "next/form";
import Link from "next/link";
import { Suspense } from "react";

import { Snippet } from "@/components/search/snippet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TASK_PRIORITIES, TASK_STATUSES } from "@/lib/domain";
import { PRIORITY_LABELS, STATUS_LABELS } from "@/lib/labels";
import { searchInput } from "@/lib/schemas/search";
import { userServiceContext } from "@/server/auth/service-context";
import { listProjects } from "@/server/services/projects";
import { searchTasks } from "@/server/services/search";

export const metadata: Metadata = { title: "Busca" };

const ARCHIVED_LABELS = {
  include: "Incluir arquivados",
  exclude: "Sem arquivados",
  only: "Só arquivados",
} as const;

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm dark:bg-input/30";

type Params = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

/** Search (RF-13) with filters: project, status, priority, label, archived. */
export default function SearchPage({ searchParams }: PageProps<"/search">) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 p-6">
      <h1 className="text-2xl font-semibold tracking-tight">Busca</h1>
      <Suspense fallback={<p className="text-sm text-muted-foreground">Carregando…</p>}>
        <Results searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Results({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const svc = await userServiceContext();
  const raw = {
    q: first(params.q) ?? "",
    project: first(params.project),
    status: first(params.status),
    priority: first(params.priority),
    label: first(params.label),
    archived: first(params.archived),
  };
  const parsed = searchInput.safeParse({ ...raw, limit: 50 });
  const [active, archived] = await Promise.all([
    listProjects(svc),
    listProjects(svc, { archived: true }),
  ]);
  const results = parsed.success ? await searchTasks(svc, parsed.data) : [];
  const filtered =
    parsed.success &&
    (raw.q ||
      raw.project ||
      raw.status ||
      raw.priority ||
      raw.label ||
      parsed.data.archived !== "include");

  return (
    <>
      <Form action="/search" className="grid gap-3" aria-label="Busca">
        <div className="flex gap-2">
          <Input
            name="q"
            type="search"
            aria-label="Buscar"
            placeholder="Palavras ou CHAVE-N"
            defaultValue={raw.q}
            maxLength={200}
            autoComplete="off"
          />
          <Button type="submit">Buscar</Button>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div className="grid gap-1">
            <Label htmlFor="search-project">Projeto</Label>
            <select
              id="search-project"
              name="project"
              defaultValue={raw.project ?? ""}
              className={selectClass}
            >
              <option value="">Todos</option>
              {active.map((p) => (
                <option key={p.id} value={p.key}>
                  {p.key} · {p.name}
                </option>
              ))}
              {archived.length > 0 ? (
                <optgroup label="Arquivados">
                  {archived.map((p) => (
                    <option key={p.id} value={p.key}>
                      {p.key} · {p.name}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </select>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="search-status">Status</Label>
            <select
              id="search-status"
              name="status"
              defaultValue={raw.status ?? ""}
              className={selectClass}
            >
              <option value="">Todos</option>
              {TASK_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="search-priority">Prioridade</Label>
            <select
              id="search-priority"
              name="priority"
              defaultValue={raw.priority ?? ""}
              className={selectClass}
            >
              <option value="">Todas</option>
              {TASK_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="search-label">Etiqueta</Label>
            <Input id="search-label" name="label" defaultValue={raw.label ?? ""} maxLength={40} />
          </div>
          <div className="grid gap-1">
            <Label htmlFor="search-archived">Arquivados</Label>
            <select
              id="search-archived"
              name="archived"
              defaultValue={raw.archived ?? "include"}
              className={selectClass}
            >
              {Object.entries(ARCHIVED_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </Form>

      {!parsed.success ? (
        <p role="alert" className="text-sm text-destructive">
          Filtros inválidos. Confira os valores.
        </p>
      ) : !filtered ? (
        <p className="text-sm text-muted-foreground">
          Busque por título, descrição, comentário ou CHAVE-N, ou escolha um filtro.
        </p>
      ) : results.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          Nada encontrado.
        </p>
      ) : (
        <ul aria-label="Resultados" className="flex flex-col divide-y rounded-lg border">
          {results.map((r) => (
            <li key={r.id}>
              <Link href={r.href} className="flex flex-col gap-1 px-4 py-3 hover:bg-accent">
                <span className="flex items-baseline gap-2">
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">{r.ref}</span>
                  <span className="font-medium">{r.title}</span>
                </span>
                {r.snippet ? (
                  <Snippet text={r.snippet} className="text-sm text-muted-foreground" />
                ) : null}
                <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                  <span>{r.project ? r.project.name : "Inbox"}</span>
                  <span>{STATUS_LABELS[r.status]}</span>
                  {r.priority !== "none" ? <span>{PRIORITY_LABELS[r.priority]}</span> : null}
                  {r.labels.length > 0 ? <span>{r.labels.join(", ")}</span> : null}
                  {r.archived ? <span>Arquivado</span> : null}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
