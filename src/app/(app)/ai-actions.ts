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
