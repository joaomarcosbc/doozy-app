import { parseArgs } from "node:util";

import { isInside, expandHome, syncBrain, type SyncResult } from "./brain.ts";
import { apiClient, type ApiClient, type Fetch } from "./client.ts";
import {
  CliError,
  checkBaseUrl,
  configPath,
  readConfig,
  resolveBaseUrl,
  writeConfig,
  type Env,
} from "./config.ts";
import * as format from "./format.ts";
import { redact } from "./redact.ts";
import {
  STATUSES,
  type List,
  type Me,
  type Project,
  type Status,
  type Task,
  type TaskDetail,
  type Today,
} from "./types.ts";

/** Everything the CLI touches outside itself, so tests can run it against a test API. */
export type Io = {
  fetch: Fetch;
  env: Env;
  home: string;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Reads the token without echoing it (from a pipe when stdin isn't a terminal). */
  readSecret: (prompt: string) => Promise<string>;
};

const HELP = `doozy: o Doozy no terminal

Uso:
  doozy login [--url URL]           cola um token (dz_…) e salva em ~/.config/doozy/config.json
  doozy add "texto" [-p CHAVE]      cria um cartão (sem -p, vai para a Inbox)
  doozy ls [-p CHAVE] [-s STATUS]   lista cartões (-p INBOX: só a Inbox)
  doozy show CHAVE-N                mostra um cartão
  doozy move CHAVE-N STATUS         move um cartão para outro status
  doozy today                       a visão Hoje
  doozy sync-brain [-p CHAVE] [--dir PASTA]
                                    importa o plano da pasta local do brain (projetos com fonte "upload");
                                    sem -p, os projetos cuja pasta do brain contém a pasta atual

Status: backlog, todo (a-fazer), in_progress (fazendo), review (revisao), done (feito)

Opções:
  --json      a resposta da API em JSON
  -h, --help  esta ajuda

Ambiente:
  DOOZY_URL     outro servidor (padrão: o da config, ou https://doozy.joaomarcos.dev)
  DOOZY_CONFIG  outro arquivo de config`;

const OPTIONS = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  project: { type: "string", short: "p" },
  status: { type: "string", short: "s" },
  url: { type: "string" },
  dir: { type: "string" },
} as const;

type Option = keyof typeof OPTIONS;

/** Which options and how many arguments each command takes. */
const COMMANDS: Record<string, { options: Option[]; args: [number, number]; usage: string }> = {
  login: { options: ["url"], args: [0, 0], usage: "doozy login [--url URL]" },
  add: { options: ["project"], args: [1, 1], usage: 'doozy add "texto" [-p CHAVE]' },
  ls: { options: ["project", "status"], args: [0, 0], usage: "doozy ls [-p CHAVE] [-s STATUS]" },
  show: { options: [], args: [1, 1], usage: "doozy show CHAVE-N" },
  move: { options: [], args: [2, 2], usage: "doozy move CHAVE-N STATUS" },
  today: { options: [], args: [0, 0], usage: "doozy today" },
  "sync-brain": {
    options: ["project", "dir"],
    args: [0, 0],
    usage: "doozy sync-brain [-p CHAVE] [--dir PASTA]",
  },
};

const STATUS_ALIASES: Record<string, Status> = {
  "a-fazer": "todo",
  afazer: "todo",
  "in-progress": "in_progress",
  fazendo: "in_progress",
  revisao: "review",
  revisão: "review",
  feito: "done",
};

export function parseStatus(raw: string): Status {
  const value = raw.trim().toLowerCase();
  const status = (STATUSES as readonly string[]).includes(value)
    ? (value as Status)
    : STATUS_ALIASES[value];
  if (!status) {
    throw new CliError(`Status desconhecido: ${raw}. Use ${STATUSES.join(", ")}.`, 2);
  }
  return status;
}

/** `abc-12` → `ABC-12`; a UUID goes as is. */
export function parseRef(raw: string): string {
  const value = raw.trim();
  if (/^[A-Za-z]{2,6}-\d+$/.test(value)) return value.toUpperCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return value;
  throw new CliError(`Cartão inválido: ${raw}. Use CHAVE-N (ex.: DOOZY-12).`, 2);
}

const projectKey = (raw: string) => raw.trim().toUpperCase();

/** All pages of a cursor-paginated list. */
async function listAll<T>(
  client: ApiClient,
  path: string,
  query: Record<string, string | undefined>,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const res = await client.request<List<T>>("GET", path, {
      query: { ...query, limit: "200", cursor },
    });
    out.push(...res.data);
    if (!res.next_cursor) break;
    cursor = res.next_cursor;
  }
  return out;
}

const TOKEN_FORMAT = /^dz_[0-9A-Za-z]{43}$/;

export async function run(argv: string[], io: Io): Promise<number> {
  const secrets: Array<string | undefined> = [];
  const out = (text: string) => io.stdout(`${redact(text, secrets)}\n`);
  const err = (text: string) => io.stderr(`${redact(text, secrets)}\n`);

  try {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    } catch (error) {
      // Node's messages are in English; the option is between quotes in them.
      const option = /'(-[^']*)'/.exec((error as Error).message)?.[1] ?? "";
      const why =
        (error as { code?: string }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
          ? `Opção desconhecida: ${option}`
          : `Opção inválida: ${option}`;
      throw new CliError(`${why}. Veja \`doozy --help\`.`, 2);
    }
    const { values, positionals } = parsed;
    const [name, ...args] = positionals;
    if (!name || name === "help" || values.help) {
      out(HELP);
      return name || values.help ? 0 : 2;
    }
    const command = COMMANDS[name];
    if (!command) throw new CliError(`Comando desconhecido: ${name}. Veja \`doozy --help\`.`, 2);
    const extra = (Object.keys(values) as Option[]).filter(
      (o) => o !== "json" && o !== "help" && !command.options.includes(o),
    );
    if (extra.length > 0 || args.length < command.args[0] || args.length > command.args[1]) {
      const what = extra.length ? `Opção não aceita aqui: --${extra[0]}. ` : "";
      throw new CliError(`${what}Uso: ${command.usage}`, 2);
    }

    const path = configPath(io.env, io.home);
    // A broken config must not lock João out of `doozy login`, which rewrites it.
    const config = await readConfig(path, err).catch((error) => {
      if (name === "login") return {} as Awaited<ReturnType<typeof readConfig>>;
      throw error;
    });
    secrets.push(config.token);
    const json = values.json === true;
    const print = (data: unknown, text: () => string) =>
      out(json ? JSON.stringify(data, null, 2) : text());

    if (name === "login") {
      const baseUrl = values.url ? checkBaseUrl(values.url) : resolveBaseUrl(io.env, config);
      const token = (await io.readSecret("Cole o token do Doozy (dz_…): ")).trim();
      secrets.push(token);
      if (!TOKEN_FORMAT.test(token)) {
        throw new CliError(
          "Isso não é um token do Doozy (dz_ e 43 letras e números). Nada foi salvo.",
          2,
        );
      }
      const me = await apiClient(baseUrl, token, io.fetch).request<Me>("GET", "/me");
      await writeConfig(path, { ...config, ...(values.url ? { url: baseUrl } : {}), token });
      print({ url: baseUrl, name: me.name, scope: me.scope, config: path }, () =>
        [
          `Conectado a ${baseUrl} como ${me.name}${me.scope ? ` (escopo ${me.scope})` : ""}.`,
          `Token salvo em ${path} (permissão 600).`,
        ].join("\n"),
      );
      return 0;
    }

    const client = apiClient(resolveBaseUrl(io.env, config), config.token, io.fetch);

    switch (name) {
      case "add": {
        const title = args[0].trim();
        if (!title) throw new CliError(`O cartão precisa de um texto. Uso: ${command.usage}`, 2);
        const body: Record<string, string> = { title };
        if (values.project && projectKey(values.project) !== "INBOX") {
          body.project = projectKey(values.project);
        }
        const task = await client.request<TaskDetail>("POST", "/tasks", { body });
        print(task, () => format.taskCreated(task));
        return 0;
      }
      case "ls": {
        const key = values.project ? projectKey(values.project) : undefined;
        const tasks = await listAll<Task>(client, "/tasks", {
          project: key && key !== "INBOX" ? key : undefined,
          inbox: key === "INBOX" ? "true" : undefined,
          status: values.status ? parseStatus(values.status) : undefined,
        });
        print({ data: tasks }, () => format.taskList(tasks));
        return 0;
      }
      case "show": {
        const task = await client.request<TaskDetail>(
          "GET",
          `/tasks/${encodeURIComponent(parseRef(args[0]))}`,
        );
        print(task, () => format.taskDetail(task));
        return 0;
      }
      case "move": {
        const ref = parseRef(args[0]);
        const status = parseStatus(args[1]);
        const task = await client.request<TaskDetail>(
          "POST",
          `/tasks/${encodeURIComponent(ref)}/move`,
          { body: { status } },
        );
        print(task, () => format.taskMoved(task));
        return 0;
      }
      case "today": {
        const today = await client.request<Today>("GET", "/today");
        print(today, () => format.today(today));
        return 0;
      }
      case "sync-brain": {
        let targets: Project[];
        if (values.project) {
          targets = [
            await client.request<Project>(
              "GET",
              `/projects/${encodeURIComponent(projectKey(values.project))}`,
            ),
          ];
        } else {
          if (values.dir) throw new CliError("Com --dir, diga o projeto: -p CHAVE.", 2);
          const all = (await client.request<List<Project>>("GET", "/projects")).data;
          targets = all.filter(
            (p) =>
              p.brain_source === "upload" &&
              p.brain_local_path &&
              isInside(io.cwd, expandHome(p.brain_local_path, io.home)),
          );
          if (targets.length === 0) {
            throw new CliError(
              "Nenhum projeto com fonte upload tem o brain nesta pasta. Use -p CHAVE (e --dir, se preciso).",
              2,
            );
          }
        }
        const results: SyncResult[] = [];
        for (const project of targets) {
          const synced = await syncBrain(client, project, {
            dir: values.dir,
            home: io.home,
            cwd: io.cwd,
          });
          for (const warning of synced.warnings) err(`Aviso: ${warning}`);
          if (!json) out(format.planImported(project.key, synced.file, synced.result));
          results.push(synced);
        }
        if (json) {
          const data = results.map((r) => ({ project: r.project.key, ...r.result }));
          out(JSON.stringify(values.project ? data[0] : data, null, 2));
        }
        return 0;
      }
    }
    throw new CliError(`Comando desconhecido: ${name}`, 2);
  } catch (error) {
    if (error instanceof CliError) {
      err(error.message);
      return error.exitCode;
    }
    err(`Erro inesperado: ${(error as Error)?.message ?? String(error)}`);
    return 1;
  }
}
