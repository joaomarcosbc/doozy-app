import type { Endpoint, HttpMethod } from "./endpoint";
import { ENDPOINTS } from "./endpoints";
import { handle, type ApiDeps } from "./handle";

export const API_PREFIX = "/api/v1";

type Compiled = { ep: Endpoint; regex: RegExp; names: string[]; statics: number };

const compiled: Compiled[] = ENDPOINTS.map((ep) => {
  const names: string[] = [];
  const segments = ep.path.split("/").filter(Boolean);
  const pattern = segments
    .map((s) => {
      const param = /^\{(\w+)\}$/.exec(s);
      if (!param) return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(param[1]);
      return "([^/]+)";
    })
    .join("/");
  return {
    ep,
    regex: new RegExp(`^/${pattern}/?$`),
    names,
    statics: segments.length - names.length,
  };
})
  // Static segments win (`/tasks/triage` over `/tasks/{ref}`), as in Next's router.
  .sort((a, b) => b.statics - a.statics);

/** The endpoint for a method and a path under /api/v1, with its parameters decoded. */
export function matchEndpoint(
  method: string,
  path: string,
): { ep: Endpoint; params: Record<string, string> } | null {
  for (const c of compiled) {
    if (c.ep.method !== method) continue;
    const m = c.regex.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    try {
      c.names.forEach((name, i) => (params[name] = decodeURIComponent(m[i + 1])));
    } catch {
      return null; // a malformed %-escape: no such resource
    }
    return { ep: c.ep, params };
  }
  return null;
}

type RouteHandler = (
  req: Request,
  ctx?: { params?: Promise<Record<string, string | string[] | undefined>> },
) => Promise<Response>;

/**
 * The handlers of one route file: `export const { GET, PATCH } = routeHandlers("/tasks/{ref}", deps)`.
 * Next decodes the path parameters; they're passed on as they come.
 */
export function routeHandlers(
  path: string,
  deps: () => ApiDeps,
): Partial<Record<HttpMethod, RouteHandler>> {
  const handlers: Partial<Record<HttpMethod, RouteHandler>> = {};
  for (const ep of ENDPOINTS.filter((e) => e.path === path)) {
    handlers[ep.method] = async (req, ctx) => {
      const raw = (await ctx?.params) ?? {}; // static routes have none
      const params = Object.fromEntries(
        Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v.join("/") : (v ?? "")]),
      );
      return handle(req, ep, params, deps());
    };
  }
  if (Object.keys(handlers).length === 0) throw new Error(`No endpoint for ${path}`);
  return handlers;
}
