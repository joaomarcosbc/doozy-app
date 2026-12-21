import { createHash, randomUUID } from "node:crypto";

import { and, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";

import type { Actor } from "@/server/auth/actor";
import type { DbOrTx } from "@/server/db/client";
import { apiRateLimits, idempotencyKeys } from "@/server/db/schema";
import { requireWrite } from "@/server/services/access";
import { withTransaction, type ServiceContext } from "@/server/services/context";
import { conflict, DomainError, unauthorized, validationFailed } from "@/server/services/errors";
import { toErrorResponse } from "@/server/http/errors";

import type { Endpoint } from "./endpoint";
import { serializers } from "./serialize";

export type ApiDeps = {
  db: () => DbOrTx;
  /** Who is calling: an agent token, João's session, or null (→ 401). */
  actor: (headers: Headers) => Promise<Actor | null>;
};

/** PRD 5.6: 600 requests per minute per token. */
export const RATE_LIMIT_PER_MINUTE = 600;
/** PRD 5.5: the same key with the same token, within 24 h, replays the first answer. */
const IDEMPOTENCY_TTL = "24 hours";

const issues = (error: z.ZodError) =>
  error.issues.map((i) => ({ path: i.path, message: i.message }));

function parse<T extends z.ZodType>(schema: T, value: unknown, where: string): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw validationFailed(
      issues(result.error).map((i) => ({ ...i, path: [where, ...i.path] })),
      `Invalid ${where}`,
    );
  }
  return result.data;
}

async function readBody(req: Request): Promise<unknown> {
  const type = req.headers.get("content-type") ?? "";
  // JSON only: also keeps cross-site HTML forms (no preflight) from reaching a session-backed write.
  if (!/^application\/json\b/i.test(type)) {
    throw validationFailed(
      [{ path: ["body"], message: "Send JSON with Content-Type: application/json" }],
      "Expected a JSON body",
    );
  }
  const text = await req.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw validationFailed([{ path: ["body"], message: "Malformed JSON" }], "Malformed JSON");
  }
}

/** `If-Match: 3` or `If-Match: "3"` → 3. Absent → undefined. */
function readIfMatch(req: Request): number | undefined {
  const raw = req.headers.get("if-match");
  if (raw === null) return undefined;
  const match = /^\s*(?:W\/)?"?(\d+)"?\s*$/.exec(raw);
  const version = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(version) || version < 1) {
    throw validationFailed([{ path: ["If-Match"], message: "Expected the resource's version" }]);
  }
  return version;
}

/** Counts this request in the token's current minute; throws `rate_limited` past the limit. */
async function rateLimit(db: DbOrTx, tokenId: string): Promise<void> {
  const [row] = await db
    .insert(apiRateLimits)
    .values({ tokenId, windowStart: sql`date_trunc('minute', now())`, count: 1 })
    .onConflictDoUpdate({
      target: [apiRateLimits.tokenId, apiRateLimits.windowStart],
      set: { count: sql`${apiRateLimits.count} + 1` },
    })
    .returning({
      count: apiRateLimits.count,
      retryAfter: sql<number>`ceil(extract(epoch from (${apiRateLimits.windowStart} + interval '1 minute' - now())))::int`,
    });
  if (row.count === 1) {
    // A new window: drop this token's old ones.
    await db
      .delete(apiRateLimits)
      .where(
        and(
          eq(apiRateLimits.tokenId, tokenId),
          lt(apiRateLimits.windowStart, sql`date_trunc('minute', now())`),
        ),
      );
  }
  if (row.count > RATE_LIMIT_PER_MINUTE) {
    throw new DomainError("rate_limited", "Too many requests", {
      limit: RATE_LIMIT_PER_MINUTE,
      retry_after: Math.max(1, row.retryAfter),
    });
  }
}

type Answer = { status: number; body: unknown };

/**
 * Runs a POST once per `Idempotency-Key` (and token): the key's row and the change commit in one
 * transaction. A repeat — even a concurrent one, which waits on the first's row — gets the
 * stored answer; the same key with a different request is a `conflict`.
 */
async function idempotent(
  svc: ServiceContext,
  tokenId: string,
  key: string,
  requestHash: string,
  run: (svc: ServiceContext) => Promise<Answer>,
): Promise<Answer & { replayed: boolean }> {
  return withTransaction(svc, async ({ tx, svc: txSvc }) => {
    const mine = and(eq(idempotencyKeys.tokenId, tokenId), eq(idempotencyKeys.key, key));
    await tx
      .delete(idempotencyKeys)
      .where(and(mine, lt(idempotencyKeys.createdAt, sql`now() - ${IDEMPOTENCY_TTL}::interval`)));
    const claimed = await tx
      .insert(idempotencyKeys)
      .values({ tokenId, key, requestHash, statusCode: 0, response: {} })
      .onConflictDoNothing()
      .returning({ key: idempotencyKeys.key });
    if (claimed.length === 0) {
      const [stored] = await tx.select().from(idempotencyKeys).where(mine);
      if (stored.requestHash !== requestHash) {
        throw conflict("This Idempotency-Key was used for a different request", {
          reason: "idempotency_key_reused",
        });
      }
      return { status: stored.statusCode, body: stored.response, replayed: true };
    }
    const answer = await run(txSvc);
    await tx
      .update(idempotencyKeys)
      .set({ statusCode: answer.status, response: answer.body as object })
      .where(mine);
    return { ...answer, replayed: false };
  });
}

/** Handles one request to an endpoint: auth, limits, validation, the call, the answer. */
export async function handle(
  req: Request,
  ep: Endpoint,
  rawParams: Record<string, string>,
  deps: ApiDeps,
): Promise<Response> {
  const requestId = randomUUID();
  // Read the request before anything can catch: while Next prerenders, this access throws its
  // "bail out" signal (the route is dynamic), which must reach Next, not become a 500 here.
  const headers = req.headers;
  void headers.get("authorization");
  try {
    const actor = await deps.actor(headers);
    if (!actor) throw unauthorized();
    const db = deps.db();
    if (actor.type === "agent") await rateLimit(db, actor.id);
    if (ep.scope === "write") requireWrite({ actor }); // a read token: 403 before anything runs

    const url = new URL(req.url);
    const query = ep.query
      ? parse(ep.query, Object.fromEntries(url.searchParams), "query")
      : (() => {
          if ([...url.searchParams.keys()].length > 0) {
            throw validationFailed([{ path: ["query"], message: "This endpoint takes no query" }]);
          }
          return {};
        })();
    const raw = ep.body ? await readBody(req) : undefined;
    const body = ep.body ? parse(ep.body, raw, "body") : undefined;
    const expectedVersion = ep.ifMatch ? readIfMatch(req) : undefined;
    const out = serializers(url.origin);

    const call = async (svc: ServiceContext): Promise<Answer> => {
      const result = await ep.run({
        svc,
        params: rawParams,
        query: query as never,
        body: body as never,
        expectedVersion,
        out,
      });
      return ep.response === null
        ? { status: 204, body: null }
        : { status: ep.status ?? 200, body: result };
    };

    const svc: ServiceContext = { db, actor };
    const key = ep.idempotent ? headers.get("idempotency-key") : null;
    let answer: Answer & { replayed?: boolean };
    if (key !== null && actor.type === "agent") {
      if (!/^[\x21-\x7e]{1,200}$/.test(key)) {
        throw validationFailed([
          { path: ["Idempotency-Key"], message: "1–200 visible ASCII characters" },
        ]);
      }
      const hash = createHash("sha256")
        .update(`${ep.method} ${url.pathname}\n${JSON.stringify(raw ?? null)}`)
        .digest("hex");
      answer = await idempotent(svc, actor.id, key, hash, call);
    } else {
      answer = await call(svc);
    }

    const answerHeaders = new Headers({ "x-request-id": requestId });
    if (answer.replayed) answerHeaders.set("idempotent-replayed", "true");
    const version = (answer.body as { version?: unknown } | null)?.version;
    if (typeof version === "number") answerHeaders.set("etag", `"${version}"`);
    if (answer.status === 204) return new Response(null, { status: 204, headers: answerHeaders });
    return Response.json(answer.body, { status: answer.status, headers: answerHeaders });
  } catch (error) {
    const response = toErrorResponse(error, requestId);
    if (error instanceof DomainError && error.code === "rate_limited") {
      response.headers.set("retry-after", String(error.details.retry_after ?? 60));
    }
    return response;
  }
}
