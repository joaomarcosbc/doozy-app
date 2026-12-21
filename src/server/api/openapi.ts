import { z } from "zod";

import type { Endpoint } from "./endpoint";
import { ENDPOINTS } from "./endpoints";
import { RATE_LIMIT_PER_MINUTE } from "./handle";
import { API_PREFIX } from "./router";
import * as S from "./schemas";

type JsonSchema = Record<string, unknown>;

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const ref = (id: string) => ({ $ref: `#/components/schemas/${id}` });

/** Named schemas keep their `.meta({ id })`; the rest are named after their operation. */
const idOf = (schema: z.ZodType, fallback: string) =>
  (z.globalRegistry.get(schema)?.id as string | undefined) ?? fallback;

function convert(registry: z.core.$ZodRegistry<{ id: string }>, io: "input" | "output") {
  const { schemas } = z.toJSONSchema(registry, {
    io,
    target: "draft-2020-12",
    unrepresentable: "any",
    uri: (id) => `#/components/schemas/${id}`,
  });
  // Components don't need their own $schema/$id.
  return Object.fromEntries(
    Object.entries(schemas).map(([id, schema]) => {
      const { $schema, $id, ...rest } = schema as JsonSchema;
      void $schema;
      void $id;
      return [id, rest];
    }),
  ) as Record<string, JsonSchema>;
}

const ERRORS: Record<number, string> = {
  401: "No token or session, or a revoked token",
  403: "A read-only token on a write, or not allowed",
  404: "Not found",
  409: "version_conflict (details.current: the resource as it is now, in this endpoint's shape) or conflict",
  422: "validation_failed (details.issues: path like body.blocked_reason or query.status, and message)",
  429: `rate_limited: more than ${RATE_LIMIT_PER_MINUTE} requests per minute for this token (Retry-After)`,
  500: "internal_error (details.request_id, also in the x-request-id header)",
};

/** The OpenAPI 3.1 document of /api/v1 (PRD 5.6), generated from the endpoints' zod schemas. */
export function openApiDocument(endpoints: Endpoint[] = ENDPOINTS) {
  const requests = z.registry<{ id: string }>();
  const responses = z.registry<{ id: string }>();
  // Every named shape is a component, so nested ones are $refs too.
  for (const schema of Object.values(S)) {
    const id = schema instanceof z.ZodType ? idOf(schema, "") : "";
    if (id) responses.add(schema as z.ZodType, { id });
  }
  const names = new Map<Endpoint, { query?: string; body?: string; response?: string }>();
  for (const ep of endpoints) {
    const n: { query?: string; body?: string; response?: string } = {};
    const op = cap(ep.operationId);
    if (ep.query) requests.add(ep.query, { id: (n.query = `${op}Query`) });
    if (ep.body) requests.add(ep.body, { id: (n.body = idOf(ep.body, `${op}Body`)) });
    if (ep.response && !responses.has(ep.response)) {
      responses.add(ep.response, { id: idOf(ep.response, `${op}Response`) });
    }
    if (ep.response) n.response = responses.get(ep.response)!.id;
    names.set(ep, n);
  }
  const requestSchemas = convert(requests, "input");
  const responseSchemas = convert(responses, "output");

  const paths: Record<string, Record<string, unknown>> = {};
  for (const ep of endpoints) {
    const n = names.get(ep)!;
    const parameters: unknown[] = [];
    for (const name of ep.path.match(/\{(\w+)\}/g) ?? []) {
      const p = name.slice(1, -1);
      parameters.push({
        name: p,
        in: "path",
        required: true,
        schema: { type: "string" },
        description:
          p === "ref"
            ? "KEY-N (old keys too), INBOX-N or the card's id"
            : p === "key"
              ? "Project key (old keys too) or id"
              : "Id",
      });
    }
    if (n.query) {
      // Query parameters are listed one by one; their schema isn't a component.
      const q = requestSchemas[n.query] as {
        properties?: Record<string, JsonSchema>;
        required?: string[];
      };
      delete requestSchemas[n.query];
      for (const [name, schema] of Object.entries(q.properties ?? {})) {
        const { description, ...rest } = schema as { description?: string };
        parameters.push({
          name,
          in: "query",
          required: q.required?.includes(name) && !("default" in rest) ? true : undefined,
          schema: rest,
          description,
        });
      }
    }
    if (ep.ifMatch) {
      parameters.push({
        name: "If-Match",
        in: "header",
        schema: { type: "string" },
        description: "The version you read (PRD 5.5). Another one → 409 with the current state.",
      });
    }
    if (ep.idempotent) {
      parameters.push({
        name: "Idempotency-Key",
        in: "header",
        schema: { type: "string", maxLength: 200 },
        description:
          "Agents: the same key with the same token within 24 h returns the first answer, with no second change (Idempotent-Replayed: true).",
      });
    }
    const status = ep.response === null ? 204 : (ep.status ?? 200);
    const errorCodes = [401, 404, 422, 429, 500, ...(ep.scope === "write" ? [403, 409] : [])];
    const operation: Record<string, unknown> = {
      operationId: ep.operationId,
      tags: [ep.tag],
      summary: ep.summary,
      description: ep.description,
      "x-scope": ep.scope,
      parameters: parameters.length
        ? parameters.map((p) => JSON.parse(JSON.stringify(p)))
        : undefined,
      requestBody: n.body
        ? { required: true, content: { "application/json": { schema: ref(n.body) } } }
        : undefined,
      responses: {
        [status]:
          status === 204
            ? { description: "Done" }
            : { description: "OK", content: { "application/json": { schema: ref(n.response!) } } },
        ...Object.fromEntries(
          [...new Set(errorCodes)]
            .sort()
            .map((code) => [code, { $ref: `#/components/responses/E${code}` }]),
        ),
      },
    };
    (paths[`${API_PREFIX}${ep.path}`] ??= {})[ep.method.toLowerCase()] = JSON.parse(
      JSON.stringify(operation),
    );
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Doozy API",
      version: "1",
      description:
        "João's task tracker. Authenticate with `Authorization: Bearer dz_…` (an agent token from /settings/tokens; `read` tokens can't write). Errors: `{ error: { code, message, details } }`. Lists answer `{ data }`, paginated ones also `next_cursor` (pass it back as `cursor`).",
    },
    servers: [{ url: "/" }],
    security: [{ bearer: [] }, { session: [] }],
    tags: [...new Set(endpoints.map((e) => e.tag))].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "Agent token (dz_…)" },
        session: { type: "apiKey", in: "cookie", name: "__Secure-better-auth.session_token" },
      },
      schemas: { ...requestSchemas, ...responseSchemas },
      responses: Object.fromEntries(
        Object.entries(ERRORS).map(([code, description]) => [
          `E${code}`,
          {
            description,
            content: { "application/json": { schema: ref("Error") } },
            ...(code === "429"
              ? {
                  headers: {
                    "Retry-After": { schema: { type: "integer" }, description: "Seconds" },
                  },
                }
              : {}),
          },
        ]),
      ),
    },
  };
}
