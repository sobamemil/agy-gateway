#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_VERSION, type RoutingBucket } from "../core/types.js";
import { resolveAuthToken, resolveGatewayBaseUrl, validateGatewayUrl } from "./daemon-client.js";
import { runSessionProxy, type ProxyOptions } from "./session-proxy.js";

const BUCKETS: ReadonlySet<string> = new Set(["auto", "gemini", "3p"]);

interface AcpOptionArguments {
  readonly bucket: RoutingBucket;
  readonly extraArgs: readonly string[];
  readonly help: boolean;
  readonly failover: boolean;
  readonly legacyModels: boolean;
  readonly version: boolean;
}

export function parseAcpOptionArguments(
  argv: readonly string[],
): { readonly ok: true; readonly value: AcpOptionArguments } | { readonly ok: false; readonly error: string } {
  const extraArgs: string[] = [];
  let bucket: RoutingBucket = "auto";
  let help = false;
  let legacyModels = false;
  let failover = true;
  let version = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--version" || argument === "-v") {
      version = true;
      continue;
    }
    if (argument === "--no-failover") {
      failover = false;
      continue;
    }
    if (argument === "--legacy-models") {
      legacyModels = true;
      continue;
    }
    if (argument === "--bucket") {
      const value = argv[index + 1];
      if (value === undefined) {
        return { ok: false, error: "--bucket requires a value: auto, gemini, or 3p." };
      }
      if (!BUCKETS.has(value)) {
        return { ok: false, error: `Invalid bucket "${value}". Use auto, gemini, or 3p.` };
      }
      bucket = value as RoutingBucket;
      index += 1;
      continue;
    }
    if (argument.startsWith("--bucket=")) {
      const value = argument.slice("--bucket=".length);
      if (!BUCKETS.has(value)) {
        return { ok: false, error: `Invalid bucket "${value}". Use auto, gemini, or 3p.` };
      }
      bucket = value as RoutingBucket;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      help = true;
    }
    extraArgs.push(argument);
  }
  return { ok: true, value: { bucket, extraArgs, help, legacyModels, failover: failover && !legacyModels, version } };
}

export function resolveDbPath(env: NodeJS.ProcessEnv = process.env, hostHome: string = homedir()): string {
  const explicit = env.AGY_GATEWAY_DB_PATH?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  const gatewayHome = env.AGY_GATEWAY_HOME?.trim();
  if (gatewayHome !== undefined && gatewayHome.length > 0) {
    return join(gatewayHome, "state.db");
  }
  return join(hostHome, ".agy-gateway", "state.db");
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: agy-gateway-acp [--bucket auto|gemini|3p] [--no-failover] [--legacy-models] [extra agy acp args...]",
      "",
      "Selects an eligible agy account through the local agy-gateway router and spawns",
      "the unmodified official `agy --no-server acp` with that account's isolated HOME.",
      "",
      "Options:",
      "  --no-failover    Disable automatic account switching and keep model normalization.",
      "                   By default only turns without output or tool calls are retried.",
      "  --legacy-models  Pass stdio through unchanged and keep deprecated result.models",
      "                   when configOptions already advertises models. Disables failover.",
      "",
    ].join("\n"),
  );
}

function resolveCliLaunchContext(
  argv: readonly string[],
): { readonly ok: true; readonly value: ProxyOptions } | { readonly ok: false; readonly exitCode: number } {
  const parsed = parseAcpOptionArguments(argv);
  if (!parsed.ok) {
    process.stderr.write(`[agy-gateway-acp] ${parsed.error}\n`);
    return { ok: false, exitCode: 2 };
  }
  if (parsed.value.version) {
    process.stdout.write(`agy-gateway-acp ${APP_VERSION}\n`);
    return { ok: false, exitCode: 0 };
  }
  if (parsed.value.help) {
    printUsage();
    return { ok: false, exitCode: 0 };
  }
  const auth = resolveAuthToken();
  if (!auth.ok) {
    process.stderr.write(`[agy-gateway-acp] ${auth.error}\n`);
    return { ok: false, exitCode: 1 };
  }
  const gatewayUrl = validateGatewayUrl(resolveGatewayBaseUrl(), auth.token);
  if (!gatewayUrl.ok) {
    process.stderr.write(`[agy-gateway-acp] ${gatewayUrl.error}\n`);
    return { ok: false, exitCode: 1 };
  }
  return {
    ok: true,
    value: {
      bucket: parsed.value.bucket,
      extraArgs: parsed.value.extraArgs,
      legacyModels: parsed.value.legacyModels,
      failover: parsed.value.failover,
      authToken: auth.token,
      gatewayUrl,
      dbPath: resolveDbPath(),
    },
  };
}

async function runAcpMultiplexer(argv: readonly string[]): Promise<number> {
  const resolved = resolveCliLaunchContext(argv);
  if (!resolved.ok) {
    return resolved.exitCode;
  }
  return runSessionProxy(resolved.value);
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  const exitCode = await runAcpMultiplexer(process.argv.slice(2));
  process.exitCode = exitCode;
}
