import type { TokenScope } from "@/lib/domain";

export const SCOPE_LABELS: Record<TokenScope, string> = {
  read: "Leitura",
  write: "Leitura e escrita",
};
