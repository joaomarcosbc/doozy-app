import { ExternalLink } from "lucide-react";
import Link from "next/link";

import { formatDateTime } from "@/lib/dates";
import { brainFileUrl } from "@/lib/plan";
import type { Project } from "@/server/services/projects";

/**
 * Where a brain file shown in the project came from (T2.7): its path, when it was last read and at
 * which commit, with a link to edit it in the brain. Or why there's nothing yet.
 */
export function BrainReadNote({
  project,
  path,
  read,
  what,
}: {
  project: Pick<Project, "key" | "brainSource" | "brainRepo">;
  path: string | null;
  read: { at: Date; path: string | null; commitSha: string | null } | null;
  /** "perguntas" or "decisões", for the text. */
  what: string;
}) {
  const settings = (
    <Link href={`/projects/${project.key}/settings`} className="underline underline-offset-4">
      Configurações
    </Link>
  );
  if (!read) {
    return (
      <p className="text-sm text-muted-foreground">
        {path ? (
          <>
            Ainda não há {what} importadas de <code>{path}</code>. Elas chegam junto com o plano, na
            próxima importação.
          </>
        ) : (
          <>
            Este projeto não tem o caminho das {what} no brain. Defina em {settings}.
          </>
        )}
      </p>
    );
  }
  const file = read.path ?? path;
  const url = brainFileUrl({
    brainSource: project.brainSource,
    brainRepo: project.brainRepo,
    planPath: file,
  });
  return (
    <p className="flex flex-wrap items-baseline gap-x-2 text-sm text-muted-foreground">
      <span>
        Lidas do brain
        {file ? (
          <>
            {" "}
            (<code>{file}</code>)
          </>
        ) : null}{" "}
        em {formatDateTime(read.at)}
        {read.commitSha ? (
          <>
            , commit <code className="font-mono">{read.commitSha.slice(0, 7)}</code>
          </>
        ) : null}
        . Só leitura: edite no brain.
      </span>
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 underline-offset-4 hover:text-foreground hover:underline"
        >
          Abrir no GitHub
          <ExternalLink aria-hidden className="size-3" />
        </a>
      ) : null}
    </p>
  );
}
