import "server-only";

import { ActivityList } from "@/components/activity/activity-list";
import type { ServiceContext } from "@/server/services/context";
import { listTaskActivity } from "@/server/services/activity";
import { listComments } from "@/server/services/comments";

const HISTORY_LIMIT = 100;

/** A card's comments and its history (RF-09, RF-15), for the detail panel. */
export async function loadCardExtras(svc: ServiceContext, taskId: string, today: string) {
  const [comments, history] = await Promise.all([
    listComments(svc, taskId),
    listTaskActivity(svc, taskId, { limit: HISTORY_LIMIT }),
  ]);
  return {
    comments,
    history: (
      <>
        <ActivityList items={history.items} label="Histórico do cartão" today={today} />
        {history.nextCursor ? (
          <p className="text-xs text-muted-foreground">
            Mostrando as {HISTORY_LIMIT} mudanças mais recentes.
          </p>
        ) : null}
      </>
    ),
  };
}
