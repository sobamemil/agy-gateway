#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { buildIsolatedEnv, resolveAgyBinary } from "../cli/agy-env.js";
import { redactAndTrim, redactedErrorMessage } from "../core/redact.js";
import { APP_VERSION, type RoutingBucket } from "../core/types.js";
import {
  loadRawProxyUrl,
  postAcpEvent,
  resolveAcpSelection,
  resolveAuthToken,
  resolveGatewayBaseUrl,
  validateGatewayUrl,
} from "./daemon-client.js";
import { createAcpResponseNormalizer, isIgnorablePipeError, pipeNdjsonStream } from "./protocol-normalize.js";
import type { AcpSelection } from "./selection.js";

const BUCKETS: ReadonlySet<string> = new Set(["auto", "gemini", "3p"]);

interface AcpOptionArguments {
  readonly bucket: RoutingBucket;
  readonly extraArgs: readonly string[];
  readonly help: boolean;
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
  let version = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--version" || argument === "-v") {
      version = true;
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
  return { ok: true, value: { bucket, extraArgs, help, legacyModels, version } };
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

function forwardedSignals(): readonly NodeJS.Signals[] {
  return process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
}

function installSignalForwarding(child: ChildProcess): () => void {
  const handlers = forwardedSignals().map((signal) => {
    const handler = (): void => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    };
    process.on(signal, handler);
    return { signal, handler };
  });
  return () => {
    for (const entry of handlers) {
      process.off(entry.signal, entry.handler);
    }
  };
}

function installPreSpawnSignalFlag(): { readonly wasSignalled: () => boolean; readonly detach: () => void } {
  let signalled = false;
  const onSignal = (): void => {
    signalled = true;
  };
  const signals = forwardedSignals();
  for (const signal of signals) {
    process.on(signal, onSignal);
  }
  return {
    wasSignalled: () => signalled,
    detach: () => {
      for (const signal of signals) {
        process.off(signal, onSignal);
      }
    },
  };
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: agy-gateway-acp [--bucket auto|gemini|3p] [--legacy-models] [extra agy acp args...]",
      "",
      "Selects an eligible agy account through the local agy-gateway router and spawns",
      "the unmodified official `agy --no-server acp` with that account's isolated HOME.",
      "",
      "Options:",
      "  --legacy-models  Pass stdio through unchanged and keep deprecated result.models",
      "                   when configOptions already advertises models.",
      "",
    ].join("\n"),
  );
}

interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error: string | null;
}

function awaitChildExit(child: ChildProcess): Promise<ChildExit> {
  return new Promise<ChildExit>((resolve) => {
    let settled = false;
    child.once("error", (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ code: null, signal: null, error: redactedErrorMessage(error, 300) });
    });
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ code, signal, error: null });
    });
  });
}

interface SpawnChildInput {
  readonly account: { readonly id: string; readonly alias: string; readonly homePath: string };
  readonly bucket: RoutingBucket;
  readonly sessionId: string;
  readonly extraArgs: readonly string[];
  readonly legacyModels: boolean;
  readonly proxyUrl: string | null;
  readonly baseUrl: string;
  readonly authToken: string | null;
  readonly onSpawn: () => void;
  readonly onReleaseIfUnspawned: () => Promise<void>;
  readonly onTerminateSent: () => void;
  readonly detachPreSpawn: () => void;
}

function attachTeardownErrorGuard(stream: Writable, label: string): () => void {
  const onError = (error: unknown): void => {
    if (isIgnorablePipeError(error)) {
      return;
    }
    process.stderr.write(`[agy-gateway-acp] ${label} stream error: ${redactedErrorMessage(error, 200)}\n`);
  };
  stream.on("error", onError);
  return () => {
    stream.off("error", onError);
  };
}

function releaseStdinForExit(): void {
  process.stdin.pause();
  if ("unref" in process.stdin && typeof process.stdin.unref === "function") {
    process.stdin.unref();
  }
}

async function spawnAndTrackChild(input: SpawnChildInput): Promise<number> {
  const binary = resolveAgyBinary(process.env);
  const env = buildIsolatedEnv({ homePath: input.account.homePath, proxyUrl: input.proxyUrl }, process.env);
  const startedAtMs = Date.now();
  const child = spawn(binary, ["--no-server", "acp", ...input.extraArgs], {
    env,
    stdio: input.legacyModels ? "inherit" : ["pipe", "pipe", "inherit"],
  });
  input.detachPreSpawn();
  const removeSignalHandlers = installSignalForwarding(child);
  const removeStdoutGuard = input.legacyModels ? undefined : attachTeardownErrorGuard(process.stdout, "stdout");
  const removeChildStdinGuard =
    !input.legacyModels && child.stdin !== null ? attachTeardownErrorGuard(child.stdin, "child stdin") : undefined;
  const stdinAbort = new AbortController();
  const stdoutAbort = new AbortController();
  const normalizer = createAcpResponseNormalizer({ keepLegacyModels: input.legacyModels });
  const pipeTasks: Promise<void>[] = [];
  if (!input.legacyModels && child.stdin !== null && child.stdout !== null) {
    pipeTasks.push(
      pipeNdjsonStream(
        process.stdin,
        child.stdin,
        (line) => {
          normalizer.trackClientLine(line);
          return line;
        },
        { endTarget: true, signal: stdinAbort.signal },
      ).catch(() => undefined),
    );
    pipeTasks.push(
      pipeNdjsonStream(
        child.stdout,
        process.stdout,
        (line) => normalizer.normalizeAgentLine(line),
        { endTarget: false, signal: stdoutAbort.signal },
      ).catch(() => undefined),
    );
  }
  const startEvent = new Promise<void>((resolveStart) => {
    child.once("spawn", () => {
      input.onSpawn();
      void postAcpEvent(
        input.baseUrl,
        {
          event: "session_start",
          sessionId: input.sessionId,
          accountId: input.account.id,
          bucket: input.bucket,
          exitCode: null,
          pid: process.pid,
        },
        input.authToken,
      ).then(resolveStart, resolveStart);
    });
    child.once("error", () => resolveStart());
  });
  try {
    const exit = await awaitChildExit(child);
    stdinAbort.abort();
    if (exit.error !== null) {
      stdoutAbort.abort();
    }
    await Promise.all(pipeTasks);
    removeSignalHandlers();
    await startEvent;
    if (exit.error !== null) {
      await input.onReleaseIfUnspawned();
      process.stderr.write(`[agy-gateway-acp] failed to start agy for account "${input.account.alias}": ${exit.error}\n`);
      return 1;
    }
    const exitCode = exit.code ?? 1;
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    input.onTerminateSent();
    await postAcpEvent(
      input.baseUrl,
      { event: "session_end", sessionId: input.sessionId, accountId: input.account.id, bucket: input.bucket, exitCode, durationMs },
      input.authToken,
    );
    return exitCode;
  } finally {
    removeSignalHandlers();
    stdinAbort.abort();
    if (!input.legacyModels) {
      releaseStdinForExit();
    }
    removeChildStdinGuard?.();
    removeStdoutGuard?.();
  }
}

function printSelectionError(selection: Extract<AcpSelection, { ok: false }>): number {
  const retry =
    selection.retryAfterMs !== null && selection.retryAfterMs > 0
      ? ` Retry after about ${Math.ceil(selection.retryAfterMs / 1000)}s.`
      : "";
  process.stderr.write(`[agy-gateway-acp] ${redactAndTrim(selection.detail, 400)}${retry}\n`);
  return 1;
}

interface CliLaunchContext {
  readonly bucket: RoutingBucket;
  readonly extraArgs: readonly string[];
  readonly legacyModels: boolean;
  readonly authToken: string | null;
  readonly gatewayUrl: { readonly baseUrl: string; readonly loopback: boolean };
  readonly dbPath: string;
}

function resolveCliLaunchContext(
  argv: readonly string[],
): { readonly ok: true; readonly value: CliLaunchContext } | { readonly ok: false; readonly exitCode: number } {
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
  const { bucket, extraArgs, legacyModels, authToken, gatewayUrl, dbPath } = resolved.value;
  const sessionId = randomUUID();
  const selection = await resolveAcpSelection(gatewayUrl, bucket, sessionId, authToken);
  if (!selection.ok) {
    return printSelectionError(selection);
  }
  const reservedRemotely = selection.reserved === true;
  if (reservedRemotely && selection.sessionId !== sessionId) {
    process.stderr.write("[agy-gateway-acp] Gateway daemon did not confirm the requested ACP session id.\n");
    return 1;
  }
  const account = selection.account;
  let childSpawned = false;
  let terminalEventSent = false;
  const releaseIfReserved = async (): Promise<void> => {
    if (reservedRemotely && !terminalEventSent) {
      terminalEventSent = true;
      await postAcpEvent(
        gatewayUrl.baseUrl,
        { event: "session_release", sessionId, accountId: account.id, bucket, exitCode: null },
        authToken,
      );
    }
  };
  const preSpawn = installPreSpawnSignalFlag();
  try {
    const proxy = await loadRawProxyUrl(dbPath, account.id, account.proxyUrl, account.hasProxyAuth === true);
    if (!proxy.ok) {
      process.stderr.write(`[agy-gateway-acp] ${redactAndTrim(proxy.error, 400)}\n`);
      return 1;
    }
    if (preSpawn.wasSignalled()) {
      return 130;
    }
    return await spawnAndTrackChild({
      account,
      bucket,
      sessionId,
      extraArgs,
      legacyModels,
      proxyUrl: proxy.proxyUrl,
      baseUrl: gatewayUrl.baseUrl,
      authToken,
      onSpawn: () => {
        childSpawned = true;
      },
      onReleaseIfUnspawned: releaseIfReserved,
      onTerminateSent: () => {
        terminalEventSent = true;
      },
      detachPreSpawn: preSpawn.detach,
    });
  } catch (error) {
    process.stderr.write(`[agy-gateway-acp] failed to launch agy: ${redactedErrorMessage(error, 300)}\n`);
    return 1;
  } finally {
    preSpawn.detach();
    if (!childSpawned) {
      await releaseIfReserved();
    }
  }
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
