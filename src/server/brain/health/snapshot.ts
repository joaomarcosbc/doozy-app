import type { BrainSource, QuestionState, TaskStatus } from "@/lib/domain";
import type { PlanImportWarning } from "@/server/db/schema";

import type { AdrHeader } from "./adr";

/**
 * Everything the health rules look at, for one project (T3.2). Built from the database only
 * (`buildHealthSnapshot`); what the database doesn't otherwise keep (brain files, ADRs, branches)
 * was collected from GitHub, or sent by `brain-sync`, into `brain_health_inputs` beforehand. A part
 * that is `null` is unknown: the rules that need it answer "sem dados", never "ok".
 */
export type HealthSnapshot = {
  project: {
    id: string;
    key: string;
    brainSource: BrainSource | null;
    brainRepo: string | null;
    appRepo: string | null;
    planPath: string | null;
  };
  /** The latest plan import; null when the plan was never imported. */
  plan: { warnings: PlanImportWarning[] } | null;
  /** The project's cards (archived ones left out). */
  tasks: HealthTask[];
  /** The brain's questions; null when no import ever read the questions file. */
  questions: Array<{ ref: string; state: QuestionState }> | null;
  /** Dates (`YYYY-MM-DD`) of `decisoes.md`'s entries; null when no import ever read it. */
  decisions: { dates: string[]; path: string | null } | null;
  /**
   * The app repo's default-branch commits kept by T2.9 (30 days); null when there's no app repo or
   * it was never synced and no push arrived.
   */
  commits: Date[] | null;
  /** The app repo's PRs merged in the last 7 days (T2.9 keeps no older ones); null as `commits`. */
  mergedPulls: Array<{ number: number; title: string; url: string; citesCard: boolean }> | null;
  /** Expected brain files and whether each exists; null when never checked. */
  brainFiles: {
    /** `exists` null: the file is expected but the check didn't cover it (its path changed since). */
    files: Array<{ path: string; exists: boolean | null }>;
    /** The ADR folder's headers; null when the folder wasn't found or read. */
    adrs: AdrHeader[] | null;
    adrDir: string;
  } | null;
  /** The app repo's branches; null when never read (or read for another repo). */
  branches: {
    defaultBranch: string | null;
    items: Array<{ name: string; committedAt: Date }>;
    /** False when the repo has more branches than were read. */
    complete: boolean;
  } | null;
};

export type HealthTask = {
  id: string;
  /** `KEY-N`. */
  ref: string;
  href: string;
  title: string;
  status: TaskStatus;
  planRef: string | null;
  planCriteria: Array<{ text: string; done: boolean }> | null;
  planPendencies: string[] | null;
  planDone: boolean | null;
  planRemoved: boolean;
  createdAt: Date;
  completedAt: Date | null;
  /** Linked to a PR (any repo, T2.8). */
  hasPullRequest: boolean;
};
