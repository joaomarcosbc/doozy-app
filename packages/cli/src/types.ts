// The parts of the API's answers the CLI reads (`/api/v1/openapi.json` has the full shapes).

export const STATUSES = ["backlog", "todo", "in_progress", "review", "done"] as const;
export type Status = (typeof STATUSES)[number];
export type Priority = "urgent" | "high" | "medium" | "low" | "none";

export type Project = {
  id: string;
  key: string;
  name: string;
  archived_at: string | null;
  brain_source: "github" | "upload" | null;
  plan_path: string | null;
  questions_path: string | null;
  decisions_path: string | null;
  brain_local_path: string | null;
};

export type Task = {
  id: string;
  ref: string;
  url: string;
  project: { id: string; key: string; name: string } | null;
  title: string;
  description_md: string;
  status: Status;
  priority: Priority;
  due_date: string | null;
  blocked: boolean;
  blocked_reason: string | null;
  labels: string[];
  archived_at: string | null;
};

export type TaskDetail = Task & {
  column: { id: string; name: string } | null;
  checklist: Array<{ text: string; done: boolean }>;
};

export type TodayReason = "in_progress" | "blocked" | "overdue" | "due_soon" | "inbox";

export type Today = {
  today: string;
  counts: Record<TodayReason, number>;
  groups: Array<{
    project: { key: string; name: string } | null;
    items: Array<{
      ref: string;
      title: string;
      status: Status;
      priority: Priority;
      due_date: string | null;
      blocked_reason: string | null;
      reasons: TodayReason[];
    }>;
  }>;
};

export type PlanImport = {
  created: number;
  updated: number;
  removed: number;
  unchanged: number;
  warnings: Array<{ code: string; message: string; line: number; ref?: string }>;
};

export type Me = { type: string; name: string; scope: "read" | "write" | null };

export type List<T> = { data: T[]; next_cursor?: string | null };
