import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { EffortLevel } from "../core/openai-format.js";
import type { Account } from "../core/types.js";

export const DEFAULT_AGY_BINARY = "/opt/homebrew/bin/agy";
const FALLBACK_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

export type AccountProcessTarget = Pick<Account, "homePath" | "proxyUrl"> & Partial<Pick<Account, "mode">> & {
  readonly isolated?: boolean;
};

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve AGY_BIN, well-known install locations, then PATH. Never invokes a shell. */
export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env, hostHome: string = homedir()): string {
  const explicit = env.AGY_BIN?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  const wellKnown = [
    DEFAULT_AGY_BINARY,
    "/usr/local/bin/agy",
    join(hostHome, ".antigravity", "antigravity", "bin", "agy"),
    join(hostHome, ".local", "bin", "agy"),
  ];
  const fromPath = (env.PATH ?? "")
    .split(delimiter)
    .filter((directory) => directory.length > 0)
    .map((directory) => join(directory, "agy"));
  const found = [...wellKnown, ...fromPath].find(isExecutableFile);
  return found ?? DEFAULT_AGY_BINARY;
}

const PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "all_proxy",
  "no_proxy",
] as const;

const XDG_HOME_DIRECTORIES: Readonly<Record<string, string>> = {
  XDG_CONFIG_HOME: ".config",
  XDG_STATE_HOME: join(".local", "state"),
  XDG_CACHE_HOME: ".cache",
  XDG_DATA_HOME: join(".local", "share"),
};

const SECRET_ENV_KEYS: ReadonlySet<string> = new Set([
  "AGY_AUTH_TOKEN",
  "AUTHORIZATION",
  "HTTP_AUTHORIZATION",
  "PROXY_AUTHORIZATION",
]);

function isBlockedChildEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return upper.startsWith("AGY_GATEWAY_") || SECRET_ENV_KEYS.has(upper);
}

/**
 * Build the child environment for an account. HOME is the only account selector.
 * Inherited proxy, gateway credentials, and host XDG paths are stripped before per-account rules are applied.
 */
export function buildIsolatedEnv(
  account: AccountProcessTarget,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !isBlockedChildEnvKey(key)) {
      env[key] = value;
    }
  }
  const isolated = account.mode === undefined
    ? account.isolated ?? (account.homePath !== (baseEnv.HOME ?? homedir()))
    : account.mode === "isolated";
  if (isolated) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    if (platform !== "darwin") {
      delete env.DBUS_SESSION_BUS_ADDRESS;
      delete env.GNOME_KEYRING_CONTROL;
    }
  }
  env.HOME = account.homePath;
  env.PATH = baseEnv.PATH ?? FALLBACK_PATH;
  for (const key of PROXY_ENV_KEYS) {
    delete env[key];
  }
  for (const [key, relativeDirectory] of Object.entries(XDG_HOME_DIRECTORIES)) {
    env[key] = join(account.homePath, relativeDirectory);
  }
  const cacheHome = join(account.homePath, XDG_HOME_DIRECTORIES.XDG_CACHE_HOME);
  env.HOMEBREW_CACHE = join(cacheHome, "homebrew");
  if (account.proxyUrl !== null && account.proxyUrl.length > 0) {
    if (account.proxyUrl.includes("[REDACTED]")) {
      throw new Error("Refusing to launch agy with a redacted proxy URL.");
    }
    env.HTTPS_PROXY = account.proxyUrl;
    env.HTTP_PROXY = account.proxyUrl;
    env.https_proxy = account.proxyUrl;
    env.http_proxy = account.proxyUrl;
  }
  return env;
}

export interface PrintArgOptions {
  readonly conversationId?: string | null;
  readonly serverMode?: "server" | "no-server";
  readonly mode?: "plan" | null;
}

export function buildPrintArgs(
  model: string,
  effort: EffortLevel | null,
  prompt: string,
  options: PrintArgOptions = {},
): string[] {
  const serverMode = options.serverMode ?? "no-server";
  const modeArgs = (options.mode ?? "plan") === "plan" ? ["--mode", "plan"] : [];
  const conversationArgs =
    options.conversationId !== undefined && options.conversationId !== null && options.conversationId.length > 0
      ? ["--conversation", options.conversationId]
      : [];
  return [
    serverMode === "server" ? "--server" : "--no-server",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    ...modeArgs,
    "--model",
    model,
    ...(effort === null ? [] : ["--effort", effort]),
    ...conversationArgs,
    "-p",
    prompt,
  ];
}
