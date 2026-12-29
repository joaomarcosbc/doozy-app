import { createHash, randomUUID } from "node:crypto";

import { and, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";

import type { Actor } from "@/server/auth/actor";
import type { DbOrTx } from "@/server/db/client";
import type { AiRuntime } from "@/server/services/ai";
import type { GapReader } from "@/server/services/gap-analysis";
import { apiRateLimits, idempotencyKeys } from "@/server/db/schema";
import { requireWrite } from "@/server/services/access";
import { withTransaction, type ServiceContext } from "@/server/services/context";
import {
  conflict,
  DomainError,
  forbidden,
  unauthorized,
  validationFailed,
} from "@/server/services/errors";
import { toErrorResponse } from "@/server/http/errors";

import { NO_REVIEW_DEPS, type ReviewDeps } from "@/server/github/pr-review";

import type { Endpoint } from "./endpoint";
import { toSnake } from "./case";
import { serializers, type Serializers } from "./serialize";

export type ApiDeps = {
  db: () => DbOrTx;
  /** Who is calling: an agent token, João's session, or null (→ 401). */
  actor: (headers: Headers) => Promise<Actor | null>;
  /** The AI (`aiRuntime()` in production, a fake in tests). Absent: AI is off. */
  ai?: () => AiRuntime;
  /** The criteria reviewer's model and GitHub client (T3.6); absent: not configured. */
  reviewer?: () => ReviewDeps;
  /** The GitHub App's reads (T3.4: `githubClientFromEnv` in production, a stub in tests). */
  github?: () => GapReader | null;
};

/** Without `deps.ai`: no client, so every AI endpoint answers `ai_not_configured`. */
export const NO_AI: AiRuntime = { client: null, model: "none", budgetUsd: 0 };
export const aiOf = (deps: Pick<ApiDeps, "ai">) => deps.ai ?? (() => NO_AI);
/** Without `deps.github`: no GitHub, and the analyses say so. */
export const githubOf = (deps: Pick<ApiDeps, "github">) => deps.github ?? (() => null);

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
export async function rateLimit(db: DbOrTx, tokenId: string): Promise<void> {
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
    // A new window (at most once a minute per token): drop this token's old windows and its
    // expired idempotency keys.
    await db
      .delete(apiRateLimits)
      .where(
        and(
          eq(apiRateLimits.tokenId, tokenId),
          lt(apiRateLimits.windowStart, sql`date_trunc('minute', now())`),
        ),
      );
    await db
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.tokenId, tokenId),
          lt(idempotencyKeys.createdAt, sql`now() - ${IDEMPOTENCY_TTL}::interval`),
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

/** JSON with object keys sorted: the same request in another key order hashes the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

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

/**
 * Writes with João's session must come from the app itself (defence in depth on top of the
 * SameSite cookie and the JSON-only bodies). Browsers send Sec-Fetch-Site or Origin; clients
 * that send neither aren't browsers, so no other site is acting through them.
 */
function sameOrigin(headers: Headers, origin: string) {
  const site = headers.get("sec-fetch-site");
  const from = headers.get("origin");
  const ok =
    site === "same-origin" ||
    site === "none" ||
    (site === null && (from === null || from === origin));
  if (!ok) throw forbidden("Cross-site request");
}

/**
 * Domain errors in the API's terms: validation paths in snake_case under `body.`/`query.` (a
 * service names `blockedReason`; the client sent `blocked_reason`), and a version conflict's
 * `details.current` as this endpoint's resource, not the database row.
 */
async function shapeError(
  error: DomainError,
  ep: Endpoint,
  params: Record<string, string>,
  svc: ServiceContext | undefined,
  out: Serializers,
) {
  if (error.code === "validation_failed" && Array.isArray(error.details.issues)) {
    const queryNames = new Set(Object.keys(ep.query?.shape ?? {}));
    error.details.issues = (error.details.issues as Array<{ path: string; message: string }>).map(
      (issue) => {
        const [head = "", ...rest] = issue.path.split(".");
        if (["body", "query", "If-Match", "Idempotency-Key"].includes(head)) return issue;
        const name = toSnake(head);
        const where = queryNames.has(name) ? "query" : ep.body ? "body" : null;
        return { ...issue, path: [where, name, ...rest].filter(Boolean).join(".") };
      },
    );
  }
  if (error.code === "version_conflict") {
    try {
      error.details.current =
        svc && ep.current ? await ep.current({ svc, params, out }) : undefined;
    } catch {
      delete error.details.current; // gone meanwhile: the 409 still says what happened
    }
    if (error.details.current === undefined) delete error.details.current;
  }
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
  const url = new URL(req.url);
  const out = serializers(url.origin);
  let svc: ServiceContext | undefined;
  try {
    const actor = await deps.actor(headers);
    if (!actor) throw unauthorized();
    const db = deps.db();
    svc = { db, actor };
    if (actor.type === "agent") await rateLimit(db, actor.id);
    if (ep.scope === "write") requireWrite({ actor }); // a read token: 403 before anything runs
    if (ep.scope === "write" && actor.type === "user") sameOrigin(headers, url.origin);

    const names = [...url.searchParams.keys()];
    const repeated = names.find((name, i) => names.indexOf(name) !== i);
    if (repeated) {
      throw validationFailed([{ path: ["query", repeated], message: "Given more than once" }]);
    }
    const query = ep.query
      ? parse(ep.query, Object.fromEntries(url.searchParams), "query")
      : (() => {
          if ([...url.searchParams.keys()].length > 0) {
            throw validationFailed([{ path: ["query"], message: "This endpoint takes no query" }]);
          }
          return {};
        })();
    if (!ep.ifMatch && headers.has("if-match")) {
      // Better a clear no than a check the client thinks it has.
      throw validationFailed([
        { path: ["If-Match"], message: "This endpoint doesn't take If-Match" },
      ]);
    }
    const expectedVersion = ep.ifMatch ? readIfMatch(req) : undefined;
    const raw = ep.body ? await readBody(req) : undefined;
    const body = ep.body ? parse(ep.body, raw, "body") : undefined;

    const call = async (svc: ServiceContext): Promise<Answer> => {
      const result = await ep.run({
        svc,
        params: rawParams,
        query: query as never,
        body: body as never,
        expectedVersion,
        out,
        ai: aiOf(deps),
        reviewer: deps.reviewer ?? (() => NO_REVIEW_DEPS),
        github: githubOf(deps),
      });
      return ep.response === null
        ? { status: 204, body: null }
        : { status: ep.status ?? 200, body: result };
    };

    const key = ep.idempotent ? headers.get("idempotency-key") : null;
    let answer: Answer & { replayed?: boolean };
    if (key !== null && actor.type === "agent") {
      if (!/^[\x21-\x7e]{1,200}$/.test(key)) {
        throw validationFailed([
          { path: ["Idempotency-Key"], message: "1–200 visible ASCII characters" },
        ]);
      }
      const hash = createHash("sha256")
        .update(`${ep.method} ${url.pathname}\n${canonicalJson(raw)}`)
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
    if (error instanceof DomainError) await shapeError(error, ep, rawParams, svc, out);
    const response = toErrorResponse(error, requestId);
    if (error instanceof DomainError && error.code === "rate_limited") {
      response.headers.set("retry-after", String(error.details.retry_after ?? 60));
    }
    return response;
  }
}
