import { CliError } from "./config.ts";

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The API's error body: `{ error: { code, message, details } }` (PRD 5.6). */
export class ApiError extends CliError {
  status: number;
  code: string;
  details: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details: Record<string, unknown>) {
    super(describeApiError(status, code, message, details));
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** What went wrong, in PT-BR, without anything from the request (the token is never part of it). */
function describeApiError(
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown>,
): string {
  switch (code) {
    case "unauthorized":
      return "Token inválido ou revogado. Crie outro em Configurações › Tokens e rode `doozy login`.";
    case "forbidden":
      return `Sem permissão: ${message}. Um token de leitura não altera nada.`;
    case "not_found":
      return `Não encontrado: ${message}.`;
    case "rate_limited":
      return `Muitas requisições. Tente de novo em ${String(details.retry_after ?? 60)} s.`;
    case "validation_failed": {
      const issues = Array.isArray(details.issues)
        ? (details.issues as Array<{ path?: unknown; message?: unknown }>)
            .map((i) => `  - ${[i.path].flat().filter(Boolean).join(".")}: ${String(i.message)}`)
            .join("\n")
        : "";
      return `Dados recusados pela API: ${message}${issues ? `\n${issues}` : ""}`;
    }
    case "conflict":
      if (details.reason === "brain_on_github") {
        return "O brain deste projeto está no GitHub: o plano vem de lá, não da pasta local.";
      }
      return `Conflito: ${message}.`;
    case "version_conflict":
      return "O cartão mudou enquanto isso. Rode o comando de novo.";
    default:
      return `Erro da API (${status} ${code}): ${message}`;
  }
}

export type ApiClient = {
  baseUrl: string;
  request<T = unknown>(
    method: string,
    path: string,
    options?: { query?: Record<string, string | undefined>; body?: unknown; auth?: boolean },
  ): Promise<T>;
};

/**
 * Calls `/api/v1` with the agent token. Redirects are refused: the token is only ever sent to the
 * configured origin, never to wherever a redirect points.
 */
export function apiClient(baseUrl: string, token: string | undefined, fetch: Fetch): ApiClient {
  return {
    baseUrl,
    async request<T>(
      method: string,
      path: string,
      options: { query?: Record<string, string | undefined>; body?: unknown; auth?: boolean } = {},
    ): Promise<T> {
      const auth = options.auth ?? true;
      if (auth && !token) {
        throw new CliError("Sem token. Rode `doozy login` e cole um token do Doozy (dz_…).");
      }
      const url = new URL(`${baseUrl}/api/v1${path}`);
      for (const [name, value] of Object.entries(options.query ?? {})) {
        if (value !== undefined) url.searchParams.set(name, value);
      }
      const headers: Record<string, string> = { accept: "application/json" };
      if (auth) headers.authorization = `Bearer ${token}`;
      if (options.body !== undefined) headers["content-type"] = "application/json";

      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          redirect: "error",
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        const cause = (error as { cause?: { code?: string; message?: string } }).cause;
        const why = cause?.code ?? cause?.message ?? (error as Error).message;
        throw new CliError(`Não foi possível falar com ${url.origin} (${why}).`);
      }

      const text = await res.text();
      let body: unknown = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          throw new CliError(`Resposta inesperada de ${url.origin} (${res.status}, não é JSON).`);
        }
      }
      if (!res.ok) {
        const error = (body as { error?: { code?: unknown; message?: unknown; details?: unknown } })
          ?.error;
        throw new ApiError(
          res.status,
          typeof error?.code === "string" ? error.code : "http_error",
          typeof error?.message === "string" ? error.message : `HTTP ${res.status}`,
          error?.details && typeof error.details === "object"
            ? (error.details as Record<string, unknown>)
            : {},
        );
      }
      return body as T;
    },
  };
}
