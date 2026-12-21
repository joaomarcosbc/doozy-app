import type { Metadata } from "next";

import { openApiDocument } from "@/server/api/openapi";

export const metadata: Metadata = { title: "API" };

type Param = {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: unknown;
};
type Operation = {
  operationId: string;
  tags: string[];
  summary: string;
  description?: string;
  "x-scope": "read" | "write";
  parameters?: Param[];
  requestBody?: { content: { "application/json": { schema: { $ref: string } } } };
  responses: Record<string, { content?: { "application/json": { schema: { $ref: string } } } }>;
};

const refName = (ref?: string) => ref?.split("/").pop();
const METHOD_STYLES: Record<string, string> = {
  get: "text-sky-700 dark:text-sky-300",
  post: "text-emerald-700 dark:text-emerald-300",
  patch: "text-orange-700 dark:text-orange-300",
  put: "text-violet-700 dark:text-violet-300",
  delete: "text-destructive",
};

/** API reference (PRD 5.6), from the same OpenAPI document as /api/v1/openapi.json. */
export default function ApiDocsPage() {
  const doc = openApiDocument();
  const ops = Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods as Record<string, Operation>).map(([method, op]) => ({
      path,
      method,
      op,
    })),
  );
  const tags = [...new Set(ops.map((o) => o.op.tags[0]))];
  const schemas = doc.components.schemas as Record<string, unknown>;
  const shown = new Set<string>();

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 p-6">
      <div className="grid gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">API</h1>
        <p className="text-sm text-muted-foreground">{doc.info.description}</p>
        <p className="text-sm">
          <a href="/api/v1/openapi.json" className="underline">
            openapi.json
          </a>{" "}
          · Tokens em{" "}
          <a href="/settings/tokens" className="underline">
            Configurações › Tokens
          </a>
        </p>
      </div>

      <nav aria-label="Recursos" className="flex flex-wrap gap-3 text-sm">
        {tags.map((tag) => (
          <a key={tag} href={`#${tag}`} className="underline">
            {tag}
          </a>
        ))}
      </nav>

      {tags.map((tag) => (
        <section key={tag} id={tag} aria-labelledby={`${tag}-h`} className="grid gap-4">
          <h2 id={`${tag}-h`} className="text-lg font-semibold">
            {tag}
          </h2>
          {ops
            .filter((o) => o.op.tags[0] === tag)
            .map(({ path, method, op }) => {
              const body = refName(op.requestBody?.content["application/json"].schema.$ref);
              const [status, ok] = Object.entries(op.responses)[0];
              const response = refName(ok.content?.["application/json"].schema.$ref);
              return (
                <article
                  key={op.operationId}
                  id={op.operationId}
                  aria-labelledby={`${op.operationId}-h`}
                  className="grid gap-2 rounded-lg border p-4 text-sm"
                >
                  <h3 id={`${op.operationId}-h`} className="flex flex-wrap items-baseline gap-2">
                    <span className={`font-mono font-semibold uppercase ${METHOD_STYLES[method]}`}>
                      {method}
                    </span>
                    <code className="font-mono">{path}</code>
                    <span className="text-muted-foreground">— {op.summary}</span>
                    {op["x-scope"] === "write" ? (
                      <span className="rounded border px-1 text-xs text-muted-foreground">
                        write
                      </span>
                    ) : null}
                  </h3>
                  {op.description ? (
                    <p className="text-muted-foreground">{op.description}</p>
                  ) : null}
                  {op.parameters?.length ? (
                    <ul className="grid gap-0.5">
                      {op.parameters.map((p) => (
                        <li key={`${p.in}-${p.name}`}>
                          <code className="font-mono">{p.name}</code>{" "}
                          <span className="text-xs text-muted-foreground">
                            ({p.in}
                            {p.required ? ", obrigatório" : ""})
                          </span>
                          {p.description ? ` ${p.description}` : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    {body ? (
                      <>
                        Corpo:{" "}
                        <a href={`#schema-${body}`} className="font-mono underline">
                          {body}
                        </a>{" "}
                        ·{" "}
                      </>
                    ) : null}
                    Resposta {status}
                    {response ? (
                      <>
                        :{" "}
                        <a href={`#schema-${response}`} className="font-mono underline">
                          {response}
                        </a>
                      </>
                    ) : null}
                  </p>
                </article>
              );
            })}
        </section>
      ))}

      <section aria-labelledby="schemas-h" className="grid gap-3">
        <h2 id="schemas-h" className="text-lg font-semibold">
          Esquemas
        </h2>
        {Object.entries(schemas).map(([name, schema]) => {
          if (shown.has(name)) return null;
          shown.add(name);
          return (
            <details key={name} id={`schema-${name}`} className="rounded-lg border p-3 text-sm">
              <summary className="cursor-pointer font-mono">{name}</summary>
              <pre className="mt-2 max-h-96 overflow-auto text-xs">
                {JSON.stringify(schema, null, 2)}
              </pre>
            </details>
          );
        })}
      </section>
    </main>
  );
}
