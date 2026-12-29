import type { z } from "zod";

import type { AiRuntime } from "@/server/services/ai";
import type { ReviewDeps } from "@/server/github/pr-review";
import type { ServiceContext } from "@/server/services/context";
import type { GapReader } from "@/server/services/gap-analysis";

import type { Serializers } from "./serialize";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export type EndpointContext<Q, B> = {
  svc: ServiceContext;
  /** Path parameters, decoded. */
  params: Record<string, string>;
  query: Q;
  body: B;
  /** From `If-Match` (PRD 5.5), when the endpoint takes it. */
  expectedVersion?: number;
  /** Shapes service results for the wire, with links from this request's origin. */
  out: Serializers;
  /** The server's AI (T3.5); read only by the endpoints that call the model. */
  ai: () => AiRuntime;
  /** What the criteria reviewer calls out to (T3.6): built on use. */
  reviewer: () => ReviewDeps;
  /** The GitHub App's reads (T3.4); null when the App isn't configured. */
  github: () => GapReader | null;
};

/**
 * One operation of /api/v1. The same definition routes the request, validates it, documents it
 * in the OpenAPI document and lets tests call it without a server.
 */
export type Endpoint = {
  method: HttpMethod;
  /** OpenAPI-style path under /api/v1, e.g. `/tasks/{ref}`. */
  path: string;
  operationId: string;
  tag: string;
  summary: string;
  description?: string;
  /** `write` endpoints refuse `read` tokens (403) before doing anything. */
  scope: "read" | "write";
  query?: z.ZodObject;
  body?: z.ZodType;
  /** `null`: answers 204 with no body. */
  response: z.ZodType | null;
  status?: 200 | 201;
  /** Takes `If-Match: <version>`. */
  ifMatch?: boolean;
  /** POST that takes `Idempotency-Key` (PRD 5.5). */
  idempotent?: boolean;
  run: (ctx: EndpointContext<never, never>) => Promise<unknown>;
  /**
   * The resource as it is now, in the API's shape: a `version_conflict` (409) carries it in
   * `details.current` (PRD 5.5), so the client can merge and retry.
   */
  current?: (
    ctx: Pick<EndpointContext<never, never>, "svc" | "params" | "out">,
  ) => Promise<unknown>;
};

export function endpoint<
  Q extends z.ZodObject | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
>(
  def: Omit<Endpoint, "run" | "query" | "body" | "current"> & {
    current?: Endpoint["current"];
    query?: Q;
    body?: B;
    run: (
      ctx: EndpointContext<
        Q extends z.ZodType ? z.output<Q> : Record<string, never>,
        B extends z.ZodType ? z.output<B> : undefined
      >,
    ) => Promise<unknown>;
  },
): Endpoint {
  return def as unknown as Endpoint;
}
