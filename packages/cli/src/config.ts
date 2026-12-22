import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** The published app. `DOOZY_URL` or `doozy login --url` point elsewhere (a local server, tests). */
export const DEFAULT_URL = "https://doozy.joaomarcos.dev";

export type Config = { url?: string; token?: string };

export type Env = Record<string, string | undefined>;

/** `~/.config/doozy/config.json`; `DOOZY_CONFIG` overrides it (tests). */
export function configPath(env: Env, home: string): string {
  return env.DOOZY_CONFIG || join(home, ".config", "doozy", "config.json");
}

export class CliError extends Error {
  /** 1: the request failed; 2: the command line was wrong. */
  exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

/** Reads the config; a missing file is an empty config. A file others can read is closed (600). */
export async function readConfig(path: string, warn: (text: string) => void): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new CliError(`Não foi possível ler ${path}.`);
  }
  if (process.platform !== "win32" && ((await stat(path)).mode & 0o077) !== 0) {
    await chmod(path, 0o600);
    warn(`Aviso: ${path} podia ser lido por outros usuários; a permissão voltou para 600.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(`${path} não é um JSON válido. Rode \`doozy login\` de novo.`);
  }
  const config: Config = {};
  if (parsed && typeof parsed === "object") {
    const { url, token } = parsed as Record<string, unknown>;
    if (typeof url === "string") config.url = url;
    if (typeof token === "string") config.token = token;
  }
  return config;
}

/**
 * Writes the config readable only by its owner: the folder 700, the file 600 from the moment it
 * exists (a temp file created with that mode, then renamed over the old one).
 */
export async function writeConfig(path: string, config: Config): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.config.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temp, 0o600); // in case the file system didn't apply the mode on creation
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** The API's base URL: env, then config, then the published app. Only HTTPS, except on this machine. */
export function resolveBaseUrl(env: Env, config: Config, override?: string): string {
  const raw = override ?? env.DOOZY_URL ?? config.url ?? DEFAULT_URL;
  return checkBaseUrl(raw);
}

export function checkBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`URL inválida: ${raw}`, 2);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    // The token goes in every request; over plain HTTP anyone on the way could read it.
    throw new CliError(`Use https:// (http:// só para localhost): ${url.origin}`, 2);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new CliError("A URL do Doozy não leva usuário, senha, query nem âncora.", 2);
  }
  return url.toString().replace(/\/+$/, "");
}
