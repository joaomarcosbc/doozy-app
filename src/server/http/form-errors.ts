import type { FormState } from "@/lib/form-state";
import { REVIEW_REASON_MESSAGES } from "@/lib/review";
import { DomainError } from "@/server/services/errors";

const CONFLICT_FIELD_MESSAGES: Record<string, string> = {
  key: "Essa chave já está em uso (ou já foi de outro projeto).",
};

const CONFLICT_REASON_MESSAGES: Record<string, string> = {
  column_not_empty: "Só dá para fazer isso com a coluna vazia. Mova os cartões antes.",
  last_column_of_status: "É a última coluna desse status; o projeto precisa de pelo menos uma.",
  not_in_inbox: "Esse cartão já saiu da Inbox.",
  task_archived: "Esse cartão está arquivado. Desarquive antes de mandá-lo para um projeto.",
  project_archived: "Esse projeto está arquivado. Desarquive antes de mandar cartões para ele.",
  ai_not_configured: "A IA não está configurada neste servidor (falta ANTHROPIC_API_KEY).",
  ai_model_unpriced: "O modelo configurado em AI_MODEL não tem preço na tabela. Nada foi enviado.",
  ai_not_enabled: "Nenhum destes projetos permite análise por IA externa.",
  ai_budget_reached:
    "O teto mensal de gasto com IA foi atingido. Nada foi enviado; suba o teto ou espere o próximo mês.",
  ai_failed: "A chamada à IA falhou. Tente de novo mais tarde.",
  ai_invalid_output: "A resposta da IA veio num formato inválido e foi descartada.",
  suggestion_target_gone: "O cartão desta sugestão foi apagado. Descarte a sugestão.",
  ai_project_archived: "O projeto está arquivado. Nada foi enviado à IA.",
  no_ready_task:
    "Nenhum cartão está pronto: todos estão bloqueados, esperam dependência ou pendência, estão em revisão ou com alguém. Nada foi enviado à IA.",
  task_in_inbox: "Mande o cartão para um projeto antes de pedir isso à IA.",
  card_archived: "O cartão está arquivado.",
  card_done: "O cartão já está feito; não há o que quebrar.",
  criteria_in_plan: "Os critérios deste cartão vêm do plano do brain; edite-os lá.",
  digest_running: "Este resumo já está sendo gerado. Espere um pouco e recarregue.",
  digest_emailed: "O e-mail desta semana já levou este resumo: ele fica como foi enviado.",
  ai_brain_shared:
    "Este cartão vem de um arquivo de plano que um projeto sem IA também usa. Nada foi enviado à IA.",
  ai_request_too_large:
    "O pedido ficou grande demais para a IA (acima do limite de caracteres). Nada foi enviado.",
  ai_sources_changed:
    "Um repo ou projeto deixou de poder ir para a IA enquanto a análise lia o GitHub. Nada foi enviado; rode de novo.",
  gap_no_sources:
    "O projeto não tem brain nem repo do app vinculados: não há o que analisar. Nada foi enviado à IA.",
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
      const reason = error.details.reason as string | undefined;
      if (reason === "checklist_changed") {
        return {
          conflict: true,
          message: "O checklist mudou em outro lugar. Recarregamos; confira e tente de novo.",
        };
      }
      if (reason && CONFLICT_REASON_MESSAGES[reason])
        return { message: CONFLICT_REASON_MESSAGES[reason] };
      if (reason && REVIEW_REASON_MESSAGES[reason]) {
        return { message: REVIEW_REASON_MESSAGES[reason] };
      }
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
      return {
        conflict: true,
        message:
          "Isso foi alterado em outro lugar. Recarregamos a versão atual; confira e tente de novo.",
      };
    case "not_found":
      return { message: "Não encontrado. Talvez tenha sido excluído." };
    case "forbidden":
    case "unauthorized":
      return { message: "Você não tem permissão para isso." };
    default:
      return { message: "Não foi possível salvar. Tente de novo." };
  }
}
