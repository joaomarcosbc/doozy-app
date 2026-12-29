import { APP_TIME_ZONE, todayISO, zonedMidnight } from "./dates";
import type { DigestEmailStatus, DigestStatus, SuggestionKind } from "./domain";
import { SUGGESTION_KIND_LABELS } from "./labels";

/**
 * The weekly digest (T3.3, RF-44), client-safe: its stored shape, its week, and the one model of
 * what it says (`digestSections`, `digestNotice`, …) that both the `/digests` screen and the e-mail
 * (`renderDigestEmail`) render, so the two can't drift apart. Pure.
 */

/** A card or PR the digest cites, resolved when it was made (the model's refs, checked). */
export type DigestLink = {
  /** `KEY-N`, or `owner/name#N` for a PR. */
  ref: string;
  /** App path for a card (`/projects/KEY/tasks/N`), GitHub URL for a PR. */
  href: string;
  title: string;
};

export type DigestItem = { text: string; cards: DigestLink[]; pullRequests: DigestLink[] };

/** What the model wrote, validated, with its citations resolved. */
export type DigestContent = {
  summary: string;
  done: DigestItem[];
  blocked: DigestItem[];
  nextSteps: DigestItem[];
  risks: DigestItem[];
};

/**
 * A project without movement for more than `STALLED_DAYS` days, computed from data, never by the
 * model. Only key, name and days, so a project with AI off can be listed without anything else.
 */
export type StalledProject = { key: string; name: string; days: number };

/** The week in numbers, from data (only the digest's own projects). */
export type DigestStats = {
  cardsCreated: number;
  cardsDone: number;
  cardsMoved: number;
  pullsOpened: number;
  pullsMerged: number;
  openQuestions: number;
};

/** A suggestion the digest made, as it was saved. */
export type DigestSuggestion = {
  id: string;
  kind: SuggestionKind;
  rationale: string;
  projectKey: string | null;
};

/** A digest as the screen, the API and the e-mail read it. */
export type DigestView = {
  id: string;
  project: { key: string; name: string } | null;
  /** Monday of the week (`YYYY-MM-DD`, São Paulo). */
  periodStart: string;
  status: DigestStatus;
  /** Why it failed or was skipped (`ai_budget_reached`, `ai_invalid_output`, …). */
  error: string | null;
  content: DigestContent | null;
  stalled: StalledProject[];
  stats: DigestStats | null;
  suggestions: DigestSuggestion[];
  costUsd: number;
  aiRunIds: string[];
  emailStatus: DigestEmailStatus | null;
  generatedAt: Date;
};

/** "Parado há mais de 14 dias" (RF-44, idea D7). */
export const STALLED_DAYS = 14;

const addDays = (day: string, days: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

export type DigestWeek = {
  /** Monday, `YYYY-MM-DD`. */
  start: string;
  /** Sunday, `YYYY-MM-DD`. */
  end: string;
  /** Monday 00:00 in São Paulo. */
  startAt: Date;
  /** The next Monday 00:00 in São Paulo (exclusive). */
  endAt: Date;
};

/** The week starting on `start` (a Monday), Monday 00:00 to Sunday 23:59:59 in São Paulo. */
export function weekStarting(start: string): DigestWeek {
  const next = addDays(start, 7);
  return {
    start,
    end: addDays(start, 6),
    startAt: zonedMidnight(start, APP_TIME_ZONE),
    endAt: zonedMidnight(next, APP_TIME_ZONE),
  };
}

/** The last complete week before `now` (São Paulo): what Monday's digest covers. */
export function previousWeek(now: Date = new Date()): DigestWeek {
  const today = todayISO(now);
  const sinceMonday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  return weekStarting(addDays(today, -sinceMonday - 7));
}

/** Whether `day` is a Monday (`YYYY-MM-DD`). */
export const isMonday = (day: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(`${day}T00:00:00Z`).getUTCDay() === 1;

const DAY_MONTH = new Intl.DateTimeFormat("pt-BR", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const DAY_MONTH_YEAR = new Intl.DateTimeFormat("pt-BR", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** "21 a 27 de dez. de 2026". */
export function weekLabel(start: string): string {
  const { end } = weekStarting(start);
  const a = new Date(`${start}T00:00:00Z`);
  const b = new Date(`${end}T00:00:00Z`);
  const from =
    start.slice(0, 7) === end.slice(0, 7)
      ? String(a.getUTCDate())
      : start.slice(0, 4) === end.slice(0, 4)
        ? DAY_MONTH.format(a)
        : DAY_MONTH_YEAR.format(a);
  return `${from} a ${DAY_MONTH_YEAR.format(b)}`;
}

// ---- what a digest says (screen and e-mail) ----

export const digestTitle = (v: Pick<DigestView, "project">) =>
  v.project ? `${v.project.key} — ${v.project.name}` : "Resumo geral";

export type DigestSection = {
  id: "done" | "blocked" | "next_steps" | "risks";
  title: string;
  items: DigestItem[];
};

const SECTIONS = [
  { id: "done", key: "done", title: "Feito" },
  { id: "blocked", key: "blocked", title: "Travado" },
  { id: "next_steps", key: "nextSteps", title: "Próximos passos" },
  { id: "risks", key: "risks", title: "Riscos" },
] as const;

/** The model's sections, in order; empty without content. */
export function digestSections(v: Pick<DigestView, "content">): DigestSection[] {
  const content = v.content;
  if (!content) return [];
  return SECTIONS.map((s) => ({ id: s.id, title: s.title, items: content[s.key] }));
}

/** Shown in a section with no item. */
export const EMPTY_SECTION = "Nada nesta semana.";

const ERROR_TEXT: Record<string, string> = {
  ai_budget_reached:
    "Teto mensal de IA atingido: este resumo não foi gerado. Suba o teto ou espere o próximo mês.",
  ai_not_configured: "A IA não está configurada (sem chave da API): este resumo não foi gerado.",
  ai_model_unpriced: "O modelo configurado não tem preço na tabela: este resumo não foi gerado.",
  ai_not_enabled: "O projeto não permite mais análise por IA: este resumo não foi gerado.",
  no_ai_projects:
    "Nenhum projeto com análise por IA ligada: o resumo geral só traz os projetos parados.",
  ai_invalid_output: "A resposta da IA veio inválida e foi descartada. Gere de novo.",
  ai_failed: "A chamada à IA falhou. Gere de novo.",
  ai_request_too_large:
    "O pedido à IA ficou grande demais (acima do limite de caracteres): este resumo não foi gerado.",
};

/** What the digest says about itself when it has no content (or is still being made). */
export function digestNotice(v: Pick<DigestView, "status" | "error">): string | null {
  switch (v.status) {
    case "ok":
      return null;
    case "running":
      return "Sendo gerado…";
    case "blocked_budget":
      return ERROR_TEXT.ai_budget_reached;
    default:
      return (v.error && ERROR_TEXT[v.error]) ?? "Este resumo não foi gerado. Gere de novo.";
  }
}

export const STALLED_TITLE = `Projetos parados há mais de ${STALLED_DAYS} dias`;

export const stalledLine = (s: StalledProject) =>
  `${s.key} — ${s.name}: ${s.days} dias sem movimento`;

export const SUGGESTIONS_TITLE = "Sugestões de ação";

export const suggestionLine = (s: DigestSuggestion) =>
  `${SUGGESTION_KIND_LABELS[s.kind]}${s.projectKey ? ` (${s.projectKey})` : ""}: ${s.rationale}`;

/** Where João decides a digest's suggestion. */
export const suggestionHref = (s: Pick<DigestSuggestion, "projectKey">) =>
  s.projectKey ? `/projects/${s.projectKey}/suggestions` : "/me";

/** The week's numbers, as one line. */
export function statsLine(s: DigestStats): string {
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  return [
    n(s.cardsCreated, "cartão criado", "cartões criados"),
    n(s.cardsDone, "concluído", "concluídos"),
    n(s.cardsMoved, "movido", "movidos"),
    n(s.pullsOpened, "PR aberto", "PRs abertos"),
    n(s.pullsMerged, "PR mergeado", "PRs mergeados"),
    n(s.openQuestions, "pergunta aberta", "perguntas abertas"),
  ].join(" · ");
}

export const formatUsd = (usd: number) =>
  `US$ ${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

export const EMAIL_STATUS_LABELS: Record<DigestEmailStatus, string> = {
  pending: "Enviando e-mail",
  sent: "E-mail enviado",
  failed: "E-mail falhou",
  not_configured: "E-mail não configurado",
};

// ---- e-mail ----

export type DigestEmail = { subject: string; html: string; text: string };

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const absolute = (href: string, baseUrl: string) => new URL(href, baseUrl).toString();

/**
 * The e-mail of one or more digests of a week (general first, then projects), from the same
 * pieces the screen renders. Links are absolute (`baseUrl`, the app's URL).
 */
export function renderDigestEmail(views: DigestView[], baseUrl: string): DigestEmail {
  const ordered = [...views].sort(
    (a, b) =>
      Number(a.project !== null) - Number(b.project !== null) ||
      (a.project?.key ?? "").localeCompare(b.project?.key ?? ""),
  );
  const week = ordered[0]?.periodStart;
  const subject = week
    ? `Doozy — resumo da semana de ${weekLabel(week)}`
    : "Doozy — resumo da semana";
  const page = absolute("/digests", baseUrl);

  const text: string[] = [subject, ""];
  const html: string[] = [
    `<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,sans-serif;line-height:1.5;max-width:640px;margin:0 auto;padding:16px">`,
    `<h1 style="font-size:20px">${escapeHtml(subject)}</h1>`,
  ];
  const linkHtml = (l: DigestLink) =>
    `<a href="${escapeHtml(absolute(l.href, baseUrl))}">${escapeHtml(l.ref)}</a>`;
  const linkText = (l: DigestLink) => `${l.ref} <${absolute(l.href, baseUrl)}>`;

  for (const v of ordered) {
    const title = digestTitle(v);
    text.push(`== ${title} ==`);
    const titleHtml = v.project
      ? `<a href="${escapeHtml(absolute(`/projects/${v.project.key}`, baseUrl))}">${escapeHtml(title)}</a>`
      : escapeHtml(title);
    html.push(`<h2 style="font-size:17px;margin-top:24px">${titleHtml}</h2>`);
    const notice = digestNotice(v);
    if (notice) {
      text.push(notice);
      html.push(`<p><strong>${escapeHtml(notice)}</strong></p>`);
    }
    if (v.content) {
      text.push(v.content.summary);
      html.push(`<p>${escapeHtml(v.content.summary)}</p>`);
    }
    if (v.stats) {
      text.push(statsLine(v.stats));
      html.push(`<p style="color:#555">${escapeHtml(statsLine(v.stats))}</p>`);
    }
    for (const section of digestSections(v)) {
      text.push("", `${section.title}:`);
      html.push(`<h3 style="font-size:15px">${escapeHtml(section.title)}</h3>`);
      if (section.items.length === 0) {
        text.push(`- ${EMPTY_SECTION}`);
        html.push(`<p>${escapeHtml(EMPTY_SECTION)}</p>`);
        continue;
      }
      html.push("<ul>");
      for (const item of section.items) {
        const links = [...item.cards, ...item.pullRequests];
        text.push(`- ${item.text}${links.length ? ` (${links.map(linkText).join(", ")})` : ""}`);
        html.push(
          `<li>${escapeHtml(item.text)}${links.length ? ` (${links.map(linkHtml).join(", ")})` : ""}</li>`,
        );
      }
      html.push("</ul>");
    }
    if (v.suggestions.length) {
      text.push("", `${SUGGESTIONS_TITLE}:`);
      html.push(`<h3 style="font-size:15px">${SUGGESTIONS_TITLE}</h3><ul>`);
      for (const s of v.suggestions) {
        const href = absolute(suggestionHref(s), baseUrl);
        text.push(`- ${suggestionLine(s)} <${href}>`);
        html.push(`<li><a href="${escapeHtml(href)}">${escapeHtml(suggestionLine(s))}</a></li>`);
      }
      html.push("</ul>");
    }
    if (v.stalled.length) {
      text.push("", `${STALLED_TITLE}:`);
      html.push(`<h3 style="font-size:15px">${escapeHtml(STALLED_TITLE)}</h3><ul>`);
      for (const s of v.stalled) {
        const href = absolute(`/projects/${s.key}`, baseUrl);
        text.push(`- ${stalledLine(s)} <${href}>`);
        html.push(`<li><a href="${escapeHtml(href)}">${escapeHtml(stalledLine(s))}</a></li>`);
      }
      html.push("</ul>");
    }
    const cost = `Custo: ${formatUsd(v.costUsd)}`;
    text.push("", cost, "");
    html.push(`<p style="color:#555;font-size:13px">${escapeHtml(cost)}</p>`);
  }
  text.push(`Ver no Doozy: ${page}`);
  html.push(`<p><a href="${escapeHtml(page)}">Ver no Doozy</a></p></body></html>`);
  return { subject, html: html.join("\n"), text: text.join("\n") };
}
