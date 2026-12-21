import { z } from "zod";

import { TOKEN_SCOPES } from "@/lib/domain";

/** Agent token creation (PRD 5.4). Shared by the settings form and the service. */
export const createAgentTokenInput = z.object({
  name: z.string().trim().min(1, "Informe um nome").max(80, "No máximo 80 caracteres"),
  scope: z.enum(TOKEN_SCOPES, "Escolha o escopo"),
});
export type CreateAgentTokenInput = z.input<typeof createAgentTokenInput>;
