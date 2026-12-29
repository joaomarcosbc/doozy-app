/**
 * Calls /api/v1 the way a client would, without a server: the same router and handler as the
 * route files, against a test database. Every answer — errors included — is checked against
 * the OpenAPI document, so the document can't drift from what the API really returns.
 */
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { expect } from "vitest";

import { handle, type ApiDeps } from "@/server/api/handle";
import { openApiDocument } from "@/server/api/openapi";
import { API_PREFIX, matchEndpoint } from "@/server/api/router";
import { actorFromHeaders } from "@/server/auth/request-actor";
import type { Database } from "@/server/db/client";
import type { AiRuntime } from "@/server/services/ai";
import type { ReviewDeps } from "@/server/github/pr-review";
import type { GapReader } from "@/server/services/gap-analysis";

const doc = openApiDocument();
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
ajv.addSchema({ $id: "doozy", components: doc.components }, "doozy");

type Operation = {
  responses: Record<
    string,
    { $ref?: string; content?: { "application/json": { schema: { $ref: string } } } }
  >;
};

function schemaRefFor(method: string, template: string, status: number): string | null {
  const op = (doc.paths[`${API_PREFIX}${template}`] as Record<string, Operation> | undefined)?.[
    method.toLowerCase()
  ];
  if (!op) throw new Error(`Not in the OpenAPI document: ${method} ${template}`);
  const response = op.responses[String(status)];
  if (!response) throw new Error(`${method} ${template} answered ${status}, not documented`);
  if (response.$ref) return "doozy#/components/schemas/Error";
  const ref = response.content?.["application/json"].schema.$ref;
  return ref ? `doozy${ref}` : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read answers loosely; the shape is checked against the OpenAPI schema above
export type ApiAnswer = { status: number; body: any; headers: Headers };

export function apiClient(
  db: () => Database,
  options: {
    ai?: () => AiRuntime;
    reviewer?: () => ReviewDeps;
    github?: () => GapReader | null;
  } = {},
) {
  let session: { id: string; name: string } | null = null;
  const deps: ApiDeps = {
    db,
    actor: (headers) => actorFromHeaders(headers, { db, sessionUser: async () => session }),
    ai: options.ai,
    reviewer: options.reviewer,
    github: options.github,
  };

  async function call(
    method: string,
    path: string,
    options: {
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
      raw?: string;
    } = {},
  ): Promise<ApiAnswer> {
    const url = new URL(`http://doozy.test${API_PREFIX}${path}`);
    const match = matchEndpoint(method, url.pathname.slice(API_PREFIX.length));
    if (!match) throw new Error(`No endpoint: ${method} ${path}`);
    const headers: Record<string, string> = { ...options.headers };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    let body: string | undefined = options.raw;
    if (options.body !== undefined) {
      headers["content-type"] ??= "application/json";
      body = JSON.stringify(options.body);
    }
    const res = await handle(
      new Request(url, { method, headers, body }),
      match.ep,
      match.params,
      deps,
    );
    const json = res.status === 204 ? null : await res.json();
    const ref = schemaRefFor(method, match.ep.path, res.status);
    if (ref) {
      const validate = ajv.getSchema(ref)!;
      if (!validate(json)) {
        expect.fail(
          `${method} ${path} → ${res.status} doesn't match ${ref}: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(json).slice(0, 500)}`,
        );
      }
    }
    return { status: res.status, body: json, headers: res.headers };
  }

  /**
   * A `fetch` for clients like the CLI: serves `/api/v1` from the same handler (and the OpenAPI
   * document), with agent tokens only. Records each request so tests can check what was sent.
   */
  function fetchApi(requests: Request[] = []) {
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const req = new Request(input, init);
      requests.push(req.clone());
      const url = new URL(req.url);
      if (url.pathname === `${API_PREFIX}/openapi.json`) return Response.json(doc);
      const match = matchEndpoint(req.method, url.pathname.slice(API_PREFIX.length));
      if (!match) return Response.json({ error: { code: "not_found" } }, { status: 404 });
      return handle(req, match.ep, match.params, {
        db,
        actor: (headers) => actorFromHeaders(headers, { db, sessionUser: async () => null }),
      });
    };
  }

  return {
    call,
    fetch: fetchApi,
    get: (path: string, token?: string) => call("GET", path, { token }),
    /** Act as João's session (cookie) for the next calls; null to stop. */
    signIn: (user: { id: string; name: string } | null) => (session = user),
  };
}
