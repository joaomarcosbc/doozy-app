"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { digestNotice } from "@/lib/digest";
import type { FormState } from "@/lib/form-state";
import { aiRuntime } from "@/server/ai";
import { userServiceContext } from "@/server/auth/service-context";
import { appBaseUrl, digestMailer } from "@/server/email/mailer";
import { toFormState } from "@/server/http/form-errors";
import { generateDigestNow } from "@/server/services/digests";

// Server Actions only parse, call a service and translate (CLAUDE.md). João's session only.

const projectKey = z
  .string()
  .regex(/^[A-Z]{2,6}$/)
  .nullable();

/**
 * "Gerar agora" on `/digests` (T3.3): the previous week's digest of one project (`key`) or the
 * general one (`null`), made again and e-mailed. One model call.
 */
export async function generateDigestAction(key: string | null): Promise<FormState> {
  const svc = await userServiceContext();
  const project = projectKey.parse(key);
  try {
    const view = await generateDigestNow(
      svc,
      aiRuntime(),
      digestMailer(),
      { project },
      { baseUrl: appBaseUrl() },
    );
    revalidatePath("/digests");
    const notice = digestNotice(view);
    return notice ? { ok: false, message: notice } : { ok: true, message: "Resumo gerado." };
  } catch (error) {
    return { ...toFormState(error), ok: false };
  }
}
