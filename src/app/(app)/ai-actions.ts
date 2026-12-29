"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import type { FormState } from "@/lib/form-state";
import { aiRuntime } from "@/server/ai";
import { userServiceContext } from "@/server/auth/service-context";
import { toFormState } from "@/server/http/form-errors";
import {
  suggestCriteria,
  suggestNextTask,
  suggestSplit,
  type AiActionResult,
} from "@/server/services/ai-actions";
import { suggestGaps } from "@/server/services/gap-analysis";
import { githubClientFromEnv } from "@/server/github/client";

// Server Actions only parse, call a service and translate (CLAUDE.md). João's session only
// (`userServiceContext` redirects anyone else); agents use the API or MCP.

/** What the AI buttons show: the message, and where the suggestions are. */
export type AiActionState = FormState & {
  /** The project's suggestions page. */
  href?: string;
  /** The suggestions the run left, as shown there. */
  items?: Array<{ id: string; kind: string; rationale: string }>;
};

const projectKey = z.string().regex(/^[A-Z]{2,6}$/);

function stateOf(result: AiActionResult, key: string): AiActionState {
  const href = `/projects/${key}/suggestions`;
  const items = result.suggestions.map((s) => ({
    id: s.id,
    kind: s.kind,
    rationale: s.rationale,
  }));
  if (result.reused) {
    return {
      ok: true,
      href,
      items,
      message:
        "Já existe uma sugestão pendente para isso. Aceite ou descarte antes de pedir outra.",
    };
  }
  if (result.created === 0 && items.length > 0) {
    return {
      ok: true,
      href,
      items,
      message: "A IA propôs o mesmo que uma sugestão ainda pendente. Aceite ou descarte essa.",
    };
  }
  if (items.length === 0) {
    return {
      ok: true,
      href,
      items,
      message: "A IA repetiu uma sugestão que você já descartou. Nada novo foi criado.",
    };
  }
  return {
    ok: true,
    href,
    items,
    message: "Sugestão criada. Nada muda até você aceitar.",
  };
}

async function run(key: string, action: () => Promise<AiActionResult>): Promise<AiActionState> {
  const k = projectKey.parse(key);
  try {
    const result = await action();
    revalidatePath("/", "layout");
    return stateOf(result, k);
  } catch (error) {
    return { ...toFormState(error), ok: false };
  }
}

/** "Próxima tarefa (IA)" on the board (RF-46). */
export async function suggestNextTaskAction(
  projectId: string,
  key: string,
): Promise<AiActionState> {
  const svc = await userServiceContext();
  const id = z.uuid().parse(projectId);
  return run(key, () => suggestNextTask(svc, aiRuntime(), id));
}

/** "O que está faltando" on the board (RF-45): reads GitHub, then asks the model. */
export async function suggestGapsAction(projectId: string, key: string): Promise<AiActionState> {
  const svc = await userServiceContext();
  const id = z.uuid().parse(projectId);
  const k = projectKey.parse(key);
  try {
    const r = await suggestGaps(svc, aiRuntime(), id, { github: githubClientFromEnv() });
    revalidatePath("/", "layout");
    const href = `/projects/${k}/suggestions`;
    const items = r.suggestions.map((s) => ({ id: s.id, kind: s.kind, rationale: s.rationale }));
    const extra = [
      r.skipped
        ? `${r.skipped} ${r.skipped === 1 ? "repetia" : "repetiam"} lacuna já descartada ou aceita.`
        : null,
      r.obsoleted
        ? `${r.obsoleted} ${r.obsoleted === 1 ? "sugestão antiga foi fechada" : "sugestões antigas foram fechadas"} como resolvida.`
        : null,
    ].filter(Boolean);
    const head =
      r.created > 0
        ? `${r.created} ${r.created === 1 ? "lacuna virou sugestão" : "lacunas viraram sugestões"}. Nada muda até você aceitar.`
        : items.length
          ? "Nenhuma lacuna nova: as que a IA achou já estão pendentes."
          : "Nenhuma lacuna nova.";
    return { ok: true, href, items, message: [head, ...extra].join(" ") };
  } catch (error) {
    return { ...toFormState(error), ok: false };
  }
}

/** "Quebrar em subtarefas" on the card (RF-47). */
export async function suggestSplitAction(taskId: string, key: string): Promise<AiActionState> {
  const svc = await userServiceContext();
  const id = z.uuid().parse(taskId);
  return run(key, () => suggestSplit(svc, aiRuntime(), id));
}

/** "Escrever critérios de aceite" on the card (RF-47). */
export async function suggestCriteriaAction(taskId: string, key: string): Promise<AiActionState> {
  const svc = await userServiceContext();
  const id = z.uuid().parse(taskId);
  return run(key, () => suggestCriteria(svc, aiRuntime(), id));
}
