import type { z } from "zod";

import type { Actor } from "@/server/auth/actor";
import type { ActivityItem } from "@/server/services/activity";
import { questionHref } from "@/lib/plan";
import type { QuestionItem } from "@/server/services/brain-content";
import type { PlanImport } from "@/server/services/plan-import";
import type { DigestItem, DigestLink, DigestView } from "@/lib/digest";
import type { Board } from "@/server/services/board";
import type { Column } from "@/server/services/columns";
import type { Comment } from "@/server/services/comments";
import type { PrReview } from "@/server/services/pr-reviews";
import type { Dependency } from "@/server/services/dependencies";
import type { TaskLink } from "@/server/services/github-links";
import type { Project, ProjectSummary, ProjectWithColumns } from "@/server/services/projects";
import type { SearchResult } from "@/server/services/search";
import type { SuggestionItem } from "@/server/services/suggestions";
import type { TaskListItem } from "@/server/services/task-list";
import type { ChecklistItem, TaskDetail } from "@/server/services/tasks";
import type { Today } from "@/server/services/today";

import type * as S from "./schemas";

// Service rows → the API's snake_case shapes (src/server/api/schemas.ts). Links are absolute,
// built from the request's origin.

type Out<T extends z.ZodType> = z.output<T>;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const stamp = (d: Date) => d.toISOString();

/** The app link for a card: its board when in a project, the Inbox otherwise. */
export function cardPath(t: {
  project: { key: string } | null;
  number: number | null;
  inboxNumber: number | null;
}) {
  return t.project ? `/projects/${t.project.key}/tasks/${t.number}` : `/inbox/${t.inboxNumber}`;
}

export function serializers(origin: string) {
  const url = (path: string) => new URL(path, origin).toString();

  const column = (c: Column): Out<typeof S.columnResponse> => ({
    id: c.id,
    project_id: c.projectId,
    name: c.name,
    status: c.status,
    position: c.position,
    version: c.version,
    created_at: stamp(c.createdAt),
    updated_at: stamp(c.updatedAt),
  });

  const projectFields = (p: Project) => ({
    id: p.id,
    key: p.key,
    name: p.name,
    color: p.color,
    icon: p.icon,
    description: p.description,
    archived_at: iso(p.archivedAt),
    app_repo: p.appRepo,
    brain_source: p.brainSource,
    brain_repo: p.brainRepo,
    plan_path: p.planPath,
    questions_path: p.questionsPath,
    decisions_path: p.decisionsPath,
    brain_local_path: p.brainLocalPath,
    version: p.version,
    created_at: stamp(p.createdAt),
    updated_at: stamp(p.updatedAt),
  });

  const task = (t: TaskListItem): Out<typeof S.taskResponse> => ({
    id: t.id,
    ref: t.ref,
    url: url(cardPath(t)),
    project: t.project ? { id: t.project.id, key: t.project.key, name: t.project.name } : null,
    number: t.number,
    inbox_number: t.inboxNumber,
    title: t.title,
    description_md: t.descriptionMd,
    status: t.status,
    column_id: t.columnId,
    priority: t.priority,
    due_date: t.dueDate,
    blocked: t.blocked,
    blocked_reason: t.blockedReason,
    labels: t.labels,
    archived_at: iso(t.archivedAt),
    completed_at: iso(t.completedAt),
    version: t.version,
    created_at: stamp(t.createdAt),
    updated_at: stamp(t.updatedAt),
  });

  const dependency = (d: Dependency): Out<typeof S.dependencyResponse> => ({
    id: d.id,
    ref: d.ref,
    title: d.title,
    status: d.status,
    plan_ref: d.planRef,
    source: d.source,
  });
  const checklistItem = (i: ChecklistItem): Out<typeof S.checklistItemResponse> => ({
    id: i.id,
    task_id: i.taskId,
    text: i.text,
    done: i.done,
    position: i.position,
    version: i.version,
    created_at: stamp(i.createdAt),
    updated_at: stamp(i.updatedAt),
  });

  const taskLink = (l: TaskLink): Out<typeof S.taskLinkResponse> => ({
    id: l.id,
    kind: l.kind,
    repo: l.repo,
    ref: l.ref,
    url: l.url,
    title: l.title,
    state: l.state,
    ci: l.ci,
    updated_at: stamp(l.updatedAt),
  });

  return {
    url,
    column,
    checklistItem,
    dependency,
    task,
    me: (a: Actor): Out<typeof S.meResponse> => ({
      type: a.type,
      id: a.id,
      name: a.name,
      scope: a.type === "agent" ? a.scope : null,
    }),
    project: (p: ProjectWithColumns): Out<typeof S.projectResponse> => ({
      ...projectFields(p),
      columns: p.columns.map(column),
    }),
    board: (b: Board): Out<typeof S.boardResponse> => ({
      project: projectFields(b.project),
      columns: b.columns.map((c) => ({
        id: c.id,
        name: c.name,
        status: c.status,
        position: c.position,
        version: c.version,
        cards: c.tasks.map((t) => ({
          id: t.id,
          ref: `${b.project.key}-${t.number}`,
          url: url(`/projects/${b.project.key}/tasks/${t.number}`),
          title: t.title,
          status: t.status,
          priority: t.priority,
          due_date: t.dueDate,
          blocked: t.blocked,
          labels: t.labels.map((l) => l.name),
          checklist: t.checklist,
          version: t.version,
        })),
      })),
    }),
    projectSummary: (p: ProjectSummary): Out<typeof S.projectSummaryResponse> => ({
      ...projectFields(p),
      counts: p.counts,
      last_activity_at: iso(p.lastActivityAt),
    }),
    taskDetail: (t: TaskDetail): Out<typeof S.taskDetailResponse> => ({
      ...task({ ...t, labels: t.labels.map((l) => l.name) }),
      plan_ref: t.planRef,
      column: t.column,
      assignee: t.assignee,
      checklist: t.checklist.map(checklistItem),
      dependencies: t.dependencies.map(dependency),
      links: t.links.map(taskLink),
    }),
    taskLink,
    comment: (c: Comment): Out<typeof S.commentResponse> => ({
      id: c.id,
      task_id: c.taskId,
      body_md: c.bodyMd,
      author: { type: c.actorType, id: c.actorId, name: c.actorName },
      version: c.version,
      created_at: stamp(c.createdAt),
      edited_at: iso(c.editedAt),
    }),
    planImport: (i: PlanImport): Out<typeof S.planImportResponse> => ({
      id: i.id,
      project_id: i.projectId,
      source: i.source,
      commit_sha: i.commitSha,
      plan_path: i.planPath,
      created: i.created,
      updated: i.updated,
      removed: i.removed,
      unchanged: i.unchanged,
      warnings: i.warnings,
      questions_path: i.questionsPath,
      question_count: i.questionCount,
      decisions_path: i.decisionsPath,
      decision_count: i.decisionCount,
      actor: { type: i.actorType, id: i.actorId, name: i.actorName },
      created_at: stamp(i.createdAt),
    }),
    prReview: (r: PrReview, taskRef: string): Out<typeof S.prReviewResponse> => ({
      id: r.id,
      task: taskRef,
      repo: r.repo,
      pr_number: r.prNumber,
      head_sha: r.headSha,
      status: r.status,
      trigger: r.trigger === "webhook" ? "webhook" : "manual",
      error: r.error,
      summary: r.result?.summary ?? null,
      truncated: r.result?.truncated ?? null,
      criteria: r.result?.criteria ?? [],
      comment_id: r.commentId,
      pr_comment: r.prComment,
      pr_comment_url: r.prCommentUrl,
      created_at: stamp(r.createdAt),
      finished_at: iso(r.finishedAt),
    }),
    digest: (d: DigestView): Out<typeof S.digestResponse> => {
      const link = (l: DigestLink) => ({ ref: l.ref, url: url(l.href), title: l.title });
      const items = (list: DigestItem[]) =>
        list.map((i) => ({
          text: i.text,
          cards: i.cards.map(link),
          pull_requests: i.pullRequests.map(link),
        }));
      return {
        id: d.id,
        project: d.project,
        week_start: d.periodStart,
        status: d.status,
        error: d.error,
        url: url(`/digests#${d.project ? d.project.key : "geral"}-${d.periodStart}`),
        content: d.content
          ? {
              summary: d.content.summary,
              done: items(d.content.done),
              blocked: items(d.content.blocked),
              next_steps: items(d.content.nextSteps),
              risks: items(d.content.risks),
            }
          : null,
        stalled: d.stalled,
        stats: d.stats
          ? {
              cards_created: d.stats.cardsCreated,
              cards_done: d.stats.cardsDone,
              cards_moved: d.stats.cardsMoved,
              pulls_opened: d.stats.pullsOpened,
              pulls_merged: d.stats.pullsMerged,
              open_questions: d.stats.openQuestions,
            }
          : null,
        suggestions: d.suggestions.map((s) => ({
          id: s.id,
          kind: s.kind,
          rationale: s.rationale,
          project_key: s.projectKey,
        })),
        cost_usd: d.costUsd,
        ai_run_ids: d.aiRunIds,
        email_status: d.emailStatus,
        generated_at: stamp(d.generatedAt),
      };
    },
    suggestion: (s: SuggestionItem): Out<typeof S.suggestionResponse> => ({
      id: s.id,
      kind: s.kind,
      origin: s.origin,
      state: s.state,
      project: s.project,
      task: s.task ? { ref: s.task.ref, url: url(s.task.href), title: s.task.title } : null,
      rationale: s.rationale,
      action: s.action,
      applied_action: s.appliedAction,
      result: s.result,
      stale: s.stale,
      created_at: stamp(s.createdAt),
      resolved_at: iso(s.resolvedAt),
    }),
    question: (q: QuestionItem): Out<typeof S.questionResponse> => ({
      id: q.id,
      ref: q.ref,
      url: url(questionHref(q.project.key, q.ref, q.state)),
      project: { id: q.project.id, key: q.project.key, name: q.project.name },
      group: q.groupTitle,
      question_md: q.questionMd,
      who: q.who,
      waiting_on: q.waitingOn,
      context_md: q.contextMd,
      answer_md: q.answerMd,
      state: q.state,
      cited_by: q.citedBy.map((c) => ({
        ref: c.ref,
        url: url(`/projects/${q.project.key}/tasks/${c.number}`),
        title: c.title,
      })),
    }),
    activity: (a: ActivityItem): Out<typeof S.activityResponse> => ({
      id: a.id,
      action: a.action,
      entity_type: a.entityType,
      entity_id: a.entityId,
      actor: a.actor,
      diff: a.diff,
      created_at: stamp(a.createdAt),
      task: a.task
        ? { ref: a.task.ref, url: a.task.href ? url(a.task.href) : null, title: a.task.title }
        : null,
      suggestion_id: a.suggestion?.id ?? null,
    }),
    label: (l: {
      id: string;
      projectId: string;
      projectKey: string;
      name: string;
      color: string | null;
    }): Out<typeof S.labelResponse> => ({
      id: l.id,
      project_id: l.projectId,
      project_key: l.projectKey,
      name: l.name,
      color: l.color,
    }),
    searchResult: (r: SearchResult): Out<typeof S.searchResultResponse> => ({
      id: r.id,
      ref: r.ref,
      url: url(r.href),
      title: r.title,
      status: r.status,
      priority: r.priority,
      project: r.project,
      archived: r.archived,
      labels: r.labels,
      snippet: r.snippet,
      exact: r.exact,
    }),
    today: (t: Today): Out<typeof S.todayResponse> => ({
      today: t.today,
      counts: t.counts,
      groups: t.groups.map((g) => ({
        project: g.project,
        counts: g.counts,
        items: g.items.map((i) => ({
          id: i.id,
          ref: i.ref,
          url: url(i.href),
          title: i.title,
          status: i.status,
          priority: i.priority,
          due_date: i.dueDate,
          blocked: i.blocked,
          blocked_reason: i.blockedReason,
          reasons: i.reasons,
        })),
      })),
    }),
  };
}

export type Serializers = ReturnType<typeof serializers>;
