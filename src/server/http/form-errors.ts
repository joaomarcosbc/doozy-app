import type { FormState } from "@/lib/form-state";
import { DomainError } from "@/server/services/errors";

const CONFLICT_FIELD_MESSAGES: Record<string, string> = {
  key: "Essa chave já está em uso (ou já foi de outro projeto).",
};

/**
 * Turns a service's domain error into form feedback in PT-BR. Unexpected errors are rethrown, so
 * they reach the error boundary and the logs instead of being shown as a field message.
 */
export function toFormState(error: unknown): FormState {
  if (!(error instanceof DomainError)) throw error;
  switch (error.code) {
    case "validation_failed": {
      const issues = (error.details.issues ?? []) as Array<{ path: string; message: string }>;
      const fieldErrors: Record<string, string> = {};
      for (const issue of issues) fieldErrors[issue.path || "form"] ??= issue.message;
      return { fieldErrors, message: "Confira os campos destacados." };
    }
    case "conflict": {
      const field = error.details.field as string | undefined;
      if (field && CONFLICT_FIELD_MESSAGES[field]) {
        return {
          fieldErrors: { [field]: CONFLICT_FIELD_MESSAGES[field] },
          message: "Confira os campos destacados.",
        };
      }
      return { message: "Conflito com outro registro." };
    }
    case "version_conflict":
      return { message: "Isso foi alterado em outro lugar. Recarregue a página e tente de novo." };
    case "not_found":
      return { message: "Não encontrado. Talvez tenha sido excluído." };
    case "forbidden":
    case "unauthorized":
      return { message: "Você não tem permissão para isso." };
    default:
      return { message: "Não foi possível salvar. Tente de novo." };
  }
}
