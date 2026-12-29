import { formatDate } from "./dates";
import type { SuggestionKind, SuggestionOrigin } from "./domain";
import {
  PRIORITY_LABELS,
  STATUS_LABELS,
  SUGGESTION_KIND_LABELS,
  SUGGESTION_ORIGIN_LABELS,
} from "./labels";
import { importCounts } from "./plan";

/** One readable line of a change: "prioridade: Média → Alta". `long` values (Markdown) fold away. */
export type ChangeLine = { field: string; from?: string; to?: string; long?: boolean };

export type DescribedActivity = { summary: string; changes: ChangeLine[] };

type Entry = { action: string; diff: Record<string, unknown> | null };
type FieldChange = { from: unknown; to: unknown };

const isChange = (v: unknown): v is FieldChange =>
  typeof v === "object" && v !== null && !Array.isArray(v) && "from" in v && "to" in v;

const FIELD_LABELS: Record<string, string> = {
  ref: "referência",
  project: "projeto",
  key: "chave",
  name: "nome",
  title: "título",
  status: "status",
  column: "coluna",
  priority: "prioridade",
  dueDate: "prazo",
  blocked: "bloqueado",
  blockedReason: "motivo do bloqueio",
  labels: "etiquetas",
  description: "descrição",
  color: "cor",
  icon: "ícone",
  text: "texto",
  done: "feito",
  order: "ordem",
  body: "texto",
  scope: "escopo",
  appRepo: "repo do app",
  brainSource: "fonte do brain",
  brainRepo: "repo do brain",
  planPath: "caminho do plano",
  questionsPath: "caminho das perguntas",
  decisionsPath: "caminho das decisões",
  brainLocalPath: "caminho local do brain",
  automationEnabled: "automação de PR",
  aiEnabled: "análise por IA externa",
  reviewCommentOnPr: "revisão de critérios no PR",
  planRef: "tarefa do plano",
  planDone: "feita no plano",
  planDoneAt: "data no plano",
  planRemovedAt: "removida do plano",
  planPrompt: "prompt",
  planCriteria: "critérios",
  planPendencies: "pendências",
  planNotes: "notas do plano",
  epicId: "fase",
  dependencies: "dependências",
};

/** Plan fields recorded only as "changed" (long text, ids): named in the summary instead. */
const PLAN_TEXT_FIELDS = [
  "planPrompt",
  "planCriteria",
  "planPendencies",
  "planNotes",
  "epicId",
  "dependencies",
];

const num = (n: unknown) => (typeof n === "number" ? n : 0);

const FIELD_ORDER = Object.keys(FIELD_LABELS);

/** Fields whose values are Markdown or other long text: shown folded, before and after. */
const LONG = new Set(["description", "body"]);

const EMPTY = "vazio";

function formatValue(field: string, value: unknown, today?: string): string {
  if (value === null || value === undefined || value === "") {
    if (field === "dueDate") return "sem prazo";
    return EMPTY;
  }
  if (field === "status" && typeof value === "string" && value in STATUS_LABELS) {
    return STATUS_LABELS[value as keyof typeof STATUS_LABELS];
  }
  if (field === "priority" && typeof value === "string" && value in PRIORITY_LABELS) {
    return PRIORITY_LABELS[value as keyof typeof PRIORITY_LABELS];
  }
  if (field === "dueDate" && typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value)) {
    return formatDate(value, today);
  }
  if (typeof value === "boolean") return value ? "sim" : "não";
  if (Array.isArray(value)) return value.length === 0 ? "nenhuma" : value.map(String).join(", ");
  if (field === "brainSource" && value === "github") return "GitHub";
  if (field === "brainSource" && value === "upload") return "envio (API ou CLI)";
  if (field === "scope" && value === "read") return "leitura";
  if (field === "scope" && value === "write") return "escrita";
  return String(value);
}

const label = (field: string) => FIELD_LABELS[field] ?? field;

/** "changed" (older entries recorded a description edit without its text). */
function changeLine(field: string, value: unknown, today?: string): ChangeLine | null {
  if (field === "description" && value === "changed") return { field: label(field) };
  if (!isChange(value)) return null;
  const line: ChangeLine = {
    field: label(field),
    from: formatValue(field, value.from, today),
    to: formatValue(field, value.to, today),
  };
  if (line.from === line.to) return null; // "status: Backlog → Backlog" says nothing
  if (LONG.has(field)) line.long = true;
  return line;
}

/** Every `{ from, to }` in the diff, in the diff's order, minus the fields named in `skip`. */
function changesOf(diff: Record<string, unknown> | null, skip: string[] = [], today?: string) {
  if (!diff) return [];
  // jsonb doesn't keep key order: show fields in a fixed one (FIELD_LABELS'), unknown ones last.
  const rank = (field: string) => {
    const i = FIELD_ORDER.indexOf(field);
    return i === -1 ? FIELD_ORDER.length : i;
  };
  return Object.entries(diff)
    .filter(([field]) => !skip.includes(field))
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([field, value]) => changeLine(field, value, today))
    .filter((c): c is ChangeLine => c !== null);
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** "; 24 perguntas (5 sem resposta), 70 decisões": what an import read besides the plan (T2.7). */
function brainFilesSummary(d: Record<string, unknown>): string {
  const parts: string[] = [];
  const q = d.questions as Record<string, unknown> | undefined;
  if (q && typeof q === "object") {
    const waiting = num(q.open) + num(q.partial);
    parts.push(
      `${num(q.total)} ${num(q.total) === 1 ? "pergunta" : "perguntas"} (${waiting} sem resposta)`,
    );
  }
  const dec = d.decisions as Record<string, unknown> | undefined;
  if (dec && typeof dec === "object") {
    parts.push(`${num(dec.total)} ${num(dec.total) === 1 ? "decisão" : "decisões"}`);
  }
  return parts.length ? `; ${parts.join(", ")}` : "";
}

/**
 * An activity entry in PT-BR (RF-15): what happened, and before → after per field, e.g.
 * "prioridade: Média → Alta"; "movido de Fazendo para Revisão".
 */
export function describeActivity({ action, diff }: Entry, today?: string): DescribedActivity {
  const d = diff ?? {};
  const changes = (skip?: string[]) => changesOf(diff, skip, today);
  switch (action) {
    case "task.created":
      return { summary: `criou ${str(d.ref)}`.trim(), changes: [] };
    case "task.updated":
      return { summary: "editou o cartão", changes: changes() };
    case "task.moved": {
      const column = isChange(d.column) ? d.column : null;
      return {
        summary: column
          ? `moveu de ${formatValue("column", column.from)} para ${formatValue("column", column.to)}`
          : "moveu o cartão",
        changes: changes(["column"]),
      };
    }
    case "task.triaged": {
      const ref = isChange(d.ref) ? d.ref : null;
      return {
        summary: ref ? `triou: ${str(ref.from)} virou ${str(ref.to)}` : "triou o cartão",
        changes: changes(["ref"]),
      };
    }
    case "task.claimed": {
      const from = isChange(d.assignee) ? str(d.assignee.from) : "";
      return {
        summary: from ? `assumiu o cartão, que estava com ${from}` : "pegou o cartão",
        changes: [],
      };
    }
    case "task.review_requested":
      return {
        summary: `pediu a revisão de critérios do PR #${num(d.pr)}${d.retry ? " de novo" : ""}`,
        changes: [],
      };
    case "task.reviewed":
      return {
        summary: `revisou os critérios no PR #${num(d.pr)}: ${num(d.met)} atendido(s), ${num(d.not_met)} não atendido(s), ${num(d.unverifiable)} não verificável(is)`,
        changes: [],
      };
    case "task.review_failed":
      return { summary: `não conseguiu revisar os critérios do PR #${num(d.pr)}`, changes: [] };
    case "task.review_pr_comment":
      return {
        summary:
          d.status === "posted"
            ? `comentou a revisão no PR #${num(d.pr)}`
            : `não conseguiu comentar a revisão no PR #${num(d.pr)}`,
        changes: [],
      };
    case "task.linked": {
      const what =
        d.kind === "pr"
          ? `o PR #${str(d.ref)}`
          : d.kind === "branch"
            ? `a branch ${str(d.ref)}`
            : `o commit ${str(d.ref).slice(0, 7)}`;
      return { summary: `ligou ${what} de ${str(d.repo)}`.trim(), changes: [] };
    }
    case "task.archived":
      return { summary: "arquivou o cartão", changes: [] };
    case "task.unarchived":
      return { summary: "desarquivou o cartão", changes: [] };
    case "task.deleted":
      return { summary: `excluiu ${str(d.ref)}`.trim(), changes: [] };
    case "checklist.added":
      return { summary: `adicionou ao checklist: ${str(d.text)}`, changes: [] };
    case "checklist.updated": {
      const done = isChange(d.done) ? d.done : null;
      const item = str(d.item);
      if (done && !isChange(d.text)) {
        return {
          summary: done.to ? `marcou como feito: ${item}` : `desmarcou: ${item}`,
          changes: [],
        };
      }
      return { summary: `editou um item do checklist`, changes: changes(["item"]) };
    }
    case "checklist.removed":
      return { summary: `removeu do checklist: ${str(d.text)}`, changes: [] };
    case "checklist.reordered":
      return { summary: "reordenou o checklist", changes: changes() };
    case "comment.added":
      return { summary: "comentou", changes: [] };
    case "comment.updated":
      return { summary: "editou um comentário", changes: changes() };
    case "comment.deleted":
      return { summary: "excluiu um comentário", changes: [] };
    case "task.plan_updated": {
      const named = PLAN_TEXT_FIELDS.filter((f) => d[f] === "changed").map(label);
      return {
        summary: named.length
          ? `atualizou pelo plano: ${named.join(", ")}`
          : "atualizou pelo plano",
        changes: changes(),
      };
    }
    case "task.plan_removed":
      return { summary: "marcou como removida do plano", changes: [] };
    case "task.dependency_added":
      return {
        summary: `passou a depender de ${str(d.depends_on)} (${str(d.title)})`,
        changes: [],
      };
    case "task.dependency_removed":
      return {
        summary: `deixou de depender de ${str(d.depends_on)} (${str(d.title)})`,
        changes: [],
      };
    case "plan.imported":
      return {
        summary: `importou o plano: ${importCounts({ created: num(d.created), updated: num(d.updated), removed: num(d.removed) })}${brainFilesSummary(d)}`,
        changes: [],
      };
    case "plan.import_failed":
      return {
        summary: `não importou o plano${d.commit ? ` (commit ${str(d.commit)})` : ""}: ${str(d.reason)}`,
        changes: [],
      };
    case "project.created":
      return { summary: `criou o projeto ${str(d.key)}`.trim(), changes: [] };
    case "project.updated":
      return { summary: "editou o projeto", changes: changes() };
    case "project.repo_synced":
      return {
        summary: `sincronizou a atividade de ${str(d.repo)}: ${num(d.commits)} ${num(d.commits) === 1 ? "commit" : "commits"}, ${num(d.pulls)} ${num(d.pulls) === 1 ? "PR aberto" : "PRs abertos"}`,
        changes: [],
      };
    case "project.brain_created": {
      const pr = d.pull_request as { number?: unknown } | undefined;
      return {
        summary: `criou o brain em ${str(d.repo)}${typeof pr?.number === "number" ? ` (PR #${pr.number})` : ""}`,
        changes: changes(),
      };
    }
    case "project.archived":
      return { summary: "arquivou o projeto", changes: [] };
    case "project.unarchived":
      return { summary: "desarquivou o projeto", changes: [] };
    case "column.created":
      return {
        summary: `criou a coluna ${str(d.name)} (${formatValue("status", d.status)})`,
        changes: [],
      };
    case "column.updated":
      return { summary: "editou uma coluna", changes: changes() };
    case "column.reordered":
      return { summary: "reordenou as colunas", changes: changes() };
    case "column.deleted":
      return { summary: `excluiu a coluna ${str(d.name)}`, changes: [] };
    case "suggestions.created": {
      const n = num(d.count);
      const origin = SUGGESTION_ORIGIN_LABELS[d.origin as SuggestionOrigin];
      return {
        summary: `${n === 1 ? "fez 1 sugestão" : `fez ${n} sugestões`}${origin ? ` (${origin})` : ""}`,
        changes: [],
      };
    }
    case "suggestion.accepted": {
      const kind = SUGGESTION_KIND_LABELS[d.kind as SuggestionKind] ?? "sugestão";
      const made = Array.isArray(d.tasks) && d.tasks.length ? `: ${d.tasks.join(", ")}` : "";
      return {
        summary: `${d.edited ? "editou e aceitou" : "aceitou"} a sugestão (${kind.toLowerCase()})${made}`,
        changes: [],
      };
    }
    case "suggestion.dismissed": {
      const kind = SUGGESTION_KIND_LABELS[d.kind as SuggestionKind] ?? "sugestão";
      return { summary: `descartou a sugestão (${kind.toLowerCase()})`, changes: [] };
    }
    case "suggestion.obsoleted": {
      const kind = SUGGESTION_KIND_LABELS[d.kind as SuggestionKind] ?? "sugestão";
      return {
        summary: `fechou a sugestão (${kind.toLowerCase()}), que não valia mais`,
        changes: [],
      };
    }
    case "token.created":
      return { summary: `criou o token ${str(d.name)}`, changes: [] };
    case "token.revoked":
      return { summary: `revogou o token ${str(d.name)}`, changes: [] };
    default:
      return { summary: action, changes: changes() };
  }
}
