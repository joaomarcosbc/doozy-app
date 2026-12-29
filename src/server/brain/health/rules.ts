import {
  HEALTH_RULE_LABELS,
  HEALTH_RULES,
  type HealthFinding,
  type HealthRuleId,
  type HealthRuleResult,
  type HealthTarget,
} from "@/lib/brain-health";
import { daysBetween, todayISO } from "@/lib/dates";
import { planDivergence, questionRefs } from "@/lib/plan";

import { isProposed } from "./adr";
import type { HealthSnapshot, HealthTask } from "./snapshot";

/**
 * The health rules (T3.2, PRD 5.15 and RF-43). Each is a pure function of the snapshot and the
 * time: findings, or "no data" when what it needs isn't known. No AI, no I/O.
 */

/** PRD 5.15: an ADR proposed longer than this; `decisoes.md` without an entry for this long. */
export const ADR_PROPOSED_DAYS = 30;
export const DECISIONS_STALE_DAYS = 30;
/** RF-43: a branch without commits for longer than this. */
export const STALE_BRANCH_DAYS = 14;
/** A card done longer ago than this isn't asked for its PR (older work predates the links). */
export const DONE_WITHOUT_PR_DAYS = 30;

export type Rule = (snapshot: HealthSnapshot, now: Date) => RuleOutcome;
/** Findings, or why the rule couldn't run. */
export type RuleOutcome =
  { findings: Omit<HealthFinding, "rule" | "severity">[]; note?: string } | { noData: string };

const DAY_MS = 86_400_000;
const noData = (why: string): RuleOutcome => ({ noData: why });

const taskTarget = (t: HealthTask): HealthTarget => ({
  type: "task",
  id: t.id,
  ref: t.ref,
  href: t.href,
});

/** "T2.3 (ABC-7)" for plan cards, "ABC-7" for the rest. */
const cardName = (t: HealthTask) => (t.planRef ? `${t.planRef} (${t.ref})` : t.ref);

const segments = (path: string) => path.split("/").map(encodeURIComponent).join("/");

function brainFileUrl(s: HealthSnapshot, path: string): string | null {
  if (s.project.brainSource !== "github" || !s.project.brainRepo) return null;
  return `https://github.com/${s.project.brainRepo}/blob/HEAD/${segments(path)}`;
}

/** `dd/mm/aaaa`, for messages. */
const br = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
/** A UTC instant as a date in João's zone. */
const dayOf = (at: Date) => todayISO(at);

const NO_BRAIN = "O projeto não tem brain vinculado.";
const NO_IMPORT = "O plano ainda não foi importado.";
const NO_APP_REPO = "O projeto não tem repo do app.";
const NO_REPO_DATA = "O repo do app ainda não foi sincronizado.";
const NO_FILES =
  "Os arquivos do brain ainda não foram conferidos (rode a saúde, ou o `doozy sync-brain`, de novo).";

/** Live plan cards: from the plan and still in it. */
const planCards = (s: HealthSnapshot) => s.tasks.filter((t) => t.planRef && !t.planRemoved);

export const RULES: Record<HealthRuleId, Rule> = {
  /** PRD 5.15: `AGENTS.md`, `README.md`, `decisoes.md` and the configured plan exist. */
  missing_files(s) {
    if (!s.project.brainSource) return noData(NO_BRAIN);
    if (!s.brainFiles) return noData(NO_FILES);
    const unknown = s.brainFiles.files.filter((f) => f.exists === null).map((f) => f.path);
    const missing = s.brainFiles.files.filter((f) => f.exists === false);
    // A file the check didn't cover is unknown: never ok on its account.
    if (missing.length === 0 && unknown.length > 0) {
      return noData(`Ainda não conferido: ${unknown.join(", ")}.`);
    }
    return {
      ...(unknown.length > 0 ? { note: `Ainda não conferido: ${unknown.join(", ")}.` } : {}),
      findings: missing.map((f) => ({
        message: `${f.path} não está no brain.`,
        target: { type: "file", path: f.path, url: null },
        proposal: { kind: "note", text: `Arquivo esperado ausente no brain: ${f.path}.` },
      })),
    };
  },

  /** PRD 5.15: a plan task without acceptance criteria. Tasks the plan marks done are left out. */
  plan_missing_criteria(s) {
    if (!s.project.brainSource) return noData(NO_BRAIN);
    if (!s.plan) return noData(NO_IMPORT);
    return {
      findings: planCards(s)
        .filter((t) => !t.planDone && (t.planCriteria ?? []).length === 0)
        .map((t) => ({
          message: `${cardName(t)} não tem critérios de aceite no plano.`,
          target: taskTarget(t),
          proposal: {
            kind: "note",
            text: `${t.planRef} (${t.ref}) não tem critérios de aceite no plano.`,
          },
        })),
      note: "Tarefas já feitas no plano não entram.",
    };
  },

  /** PRD 5.15: a task depends on a task or phase that isn't in the plan (the import's warnings). */
  plan_unknown_dependency(s) {
    if (!s.project.brainSource) return noData(NO_BRAIN);
    if (!s.plan) return noData(NO_IMPORT);
    const byRef = new Map(planCards(s).map((t) => [t.planRef!.toUpperCase(), t]));
    return {
      findings: s.plan.warnings
        .filter((w) => !w.file && (w.code === "unknown_dependency" || w.code === "unknown_phase"))
        .map((w) => {
          const task = w.ref ? byRef.get(w.ref.toUpperCase()) : undefined;
          return {
            message: `${w.message} (linha ${w.line} do plano)`,
            target: task
              ? taskTarget(task)
              : {
                  type: "file" as const,
                  path: s.project.planPath ?? "plano",
                  url: s.project.planPath ? brainFileUrl(s, s.project.planPath) : null,
                },
            proposal: { kind: "note" as const, text: `Dependência inexistente: ${w.message}` },
          };
        }),
    };
  },

  /**
   * PRD 5.15: a card in `todo` or `in_progress` has a pendency citing a question that is still
   * open (not answered; a partial answer is still open).
   */
  open_question_pendency(s) {
    if (!s.project.brainSource) return noData(NO_BRAIN);
    if (!s.questions) return noData("As perguntas do brain ainda não foram importadas.");
    const open = new Map(
      s.questions.filter((q) => q.state !== "answered").map((q) => [q.ref, q] as const),
    );
    const findings: Omit<HealthFinding, "rule" | "severity">[] = [];
    for (const t of s.tasks) {
      if (t.status !== "todo" && t.status !== "in_progress") continue;
      const cited = new Set((t.planPendencies ?? []).flatMap((p) => questionRefs(p)));
      for (const ref of cited) {
        if (!open.has(ref)) continue;
        findings.push({
          message: `${cardName(t)} está em ${t.status === "todo" ? "A fazer" : "Fazendo"} com a pergunta ${ref} em aberto como pendência.`,
          target: taskTarget(t),
          proposal: {
            kind: "note",
            text: `${t.ref} está em andamento com a pergunta ${ref} em aberto como pendência.`,
          },
        });
      }
    }
    return { findings };
  },

  /** PRD 5.15: an ADR with `Status: Proposto` dated more than 30 days ago. */
  adr_proposed_stale(s, now) {
    if (!s.project.brainSource) return noData(NO_BRAIN);
    if (!s.brainFiles) return noData(NO_FILES);
    if (!s.brainFiles.adrs) {
      return noData(`A pasta de ADRs (${s.brainFiles.adrDir}/) não foi encontrada no brain.`);
    }
    const today = todayISO(now);
    const proposed = s.brainFiles.adrs.filter((a) => isProposed(a.status));
    const undated = proposed.filter((a) => !a.date).length;
    return {
      findings: proposed
        .filter((a) => a.date && daysBetween(a.date, today) > ADR_PROPOSED_DAYS)
        .map((a) => ({
          message: `${a.title ?? a.path} está Proposto desde ${br(a.date!)}.`,
          target: { type: "file", path: a.path, url: brainFileUrl(s, a.path) },
          proposal: {
            kind: "note",
            text: `ADR proposto há mais de ${ADR_PROPOSED_DAYS} dias: ${a.path} (desde ${br(a.date!)}). Aceite, substitua ou descarte.`,
          },
        })),
      ...(undated > 0
        ? { note: `${undated} ADR proposto sem data (Data: dd/mm/aaaa) não foi avaliado.` }
        : {}),
    };
  },

  /**
   * PRD 5.15: `decisoes.md` has no entry in the last 30 days while the app repo had commits in
   * them.
   */
  decisions_stale(s, now) {
    if (!s.project.brainSource) return noData(NO_BRAIN);
    if (!s.decisions) return noData("O decisoes.md ainda não foi importado.");
    if (!s.project.appRepo) return noData(NO_APP_REPO);
    if (!s.commits) return noData(NO_REPO_DATA);
    const since = now.getTime() - DECISIONS_STALE_DAYS * DAY_MS;
    const today = todayISO(now);
    const latest = s.decisions.dates.reduce<string | null>((a, b) => (a && a > b ? a : b), null);
    if (latest && daysBetween(latest, today) <= DECISIONS_STALE_DAYS) return { findings: [] };
    const recent = s.commits.filter((c) => c.getTime() >= since).length;
    if (recent === 0) return { findings: [], note: "Sem commits no repo do app no período." };
    const path = s.decisions.path ?? "decisoes.md";
    const since_ = latest ? `desde ${br(latest)}` : "nenhuma entrada com data";
    return {
      findings: [
        {
          message: `${path} sem entrada há mais de ${DECISIONS_STALE_DAYS} dias (${since_}), com ${recent} ${recent === 1 ? "commit" : "commits"} no repo do app no período.`,
          target: { type: "file", path, url: brainFileUrl(s, path) },
          proposal: {
            kind: "note",
            text: `${path} sem entrada nova (${since_}) enquanto o repo do app teve commits: registre as decisões do período.`,
          },
        },
      ],
    };
  },

  /**
   * RF-24 / T2.4's divergence: the plan says done and the card isn't (proposes moving it to done),
   * or the card is done and the plan isn't (a note: the brain is behind).
   */
  plan_divergence(s) {
    if (!s.project.brainSource) return noData(NO_BRAIN);
    if (!s.plan) return noData(NO_IMPORT);
    const findings: Omit<HealthFinding, "rule" | "severity">[] = [];
    for (const t of planCards(s)) {
      const d = planDivergence({
        planDone: t.planDone,
        planRemoved: t.planRemoved,
        status: t.status,
      });
      if (d === "done_in_plan") {
        findings.push({
          message: `${cardName(t)} está feita no plano, mas não no quadro.`,
          target: taskTarget(t),
          proposal: { kind: "move_task", taskId: t.id, status: "done" },
        });
      } else if (d === "open_in_plan") {
        findings.push({
          message: `${cardName(t)} está feita no quadro, mas aberta no plano.`,
          target: taskTarget(t),
          proposal: {
            kind: "note",
            text: `${t.planRef} (${t.ref}) está feita no Doozy e aberta no plano: marque **Status:** FEITO no brain.`,
          },
        });
      }
    }
    return { findings };
  },

  /**
   * RF-43: a card done in the last 30 days with no linked PR. A card born done (imported as done
   * from the plan) doesn't count: its work predates the link.
   */
  done_without_pr(s, now) {
    if (!s.project.appRepo) return noData(NO_APP_REPO);
    const since = now.getTime() - DONE_WITHOUT_PR_DAYS * DAY_MS;
    return {
      findings: s.tasks
        .filter(
          (t) =>
            t.status === "done" &&
            t.completedAt &&
            t.completedAt.getTime() >= since &&
            t.completedAt.getTime() - t.createdAt.getTime() > 60_000 &&
            !t.hasPullRequest,
        )
        .map((t) => ({
          message: `${cardName(t)} está feita sem PR ligado.`,
          target: taskTarget(t),
          proposal: {
            kind: "note",
            text: `${t.ref} foi feita sem PR ligado: ligue o PR (link_pull_request) ou confirme que não houve código.`,
          },
        })),
      note: `Cartões feitos nos últimos ${DONE_WITHOUT_PR_DAYS} dias.`,
    };
  },

  /** RF-43: a PR merged (in the last 7 days kept by the repo panel) that cites no card. */
  merged_pr_without_task(s) {
    if (!s.project.appRepo) return noData(NO_APP_REPO);
    if (!s.mergedPulls) return noData(NO_REPO_DATA);
    return {
      findings: s.mergedPulls
        .filter((p) => !p.citesCard)
        .map((p) => ({
          message: `PR #${p.number} (${p.title}) foi mergeado sem citar um cartão.`,
          target: { type: "pr", number: p.number, url: p.url },
          proposal: {
            kind: "note",
            text: `PR #${p.number} de ${s.project.appRepo} foi mergeado sem citar um cartão (CHAVE-N ou Tn.m no título ou na branch).`,
          },
        })),
      note: "PRs mergeados nos últimos 7 dias.",
    };
  },

  /** RF-43: a branch (not the default one) whose last commit is older than 14 days. */
  stale_branch(s, now) {
    if (!s.project.appRepo) return noData(NO_APP_REPO);
    if (!s.branches) return noData("As branches do repo do app ainda não foram lidas.");
    const limit = now.getTime() - STALE_BRANCH_DAYS * DAY_MS;
    const repo = s.project.appRepo;
    return {
      findings: s.branches.items
        .filter((b) => b.name !== s.branches!.defaultBranch && b.committedAt.getTime() < limit)
        .map((b) => ({
          message: `A branch ${b.name} está sem commit desde ${br(dayOf(b.committedAt))}.`,
          target: {
            type: "branch",
            name: b.name,
            url: `https://github.com/${repo}/tree/${segments(b.name)}`,
          },
          proposal: {
            kind: "note",
            text: `Branch ${b.name} de ${repo} sem commit desde ${br(dayOf(b.committedAt))}: termine, faça merge ou apague.`,
          },
        })),
      ...(s.branches.complete ? {} : { note: "Só as primeiras 300 branches foram lidas." }),
    };
  },
};

/** Runs every rule; a rule's findings carry its id and severity. */
export function evaluateHealth(snapshot: HealthSnapshot, now: Date): HealthRuleResult[] {
  return HEALTH_RULES.map((rule) => {
    const outcome = RULES[rule](snapshot, now);
    if ("noData" in outcome) {
      return { rule, status: "no_data" as const, findings: [], note: outcome.noData };
    }
    const severity = HEALTH_RULE_LABELS[rule].severity;
    const findings = outcome.findings.map((f) => ({ ...f, rule, severity }));
    return {
      rule,
      status: findings.length > 0 ? severity : ("ok" as const),
      findings,
      ...(outcome.note ? { note: outcome.note } : {}),
    };
  });
}
