import { spawn, type ChildProcess } from "node:child_process";
import { redactedErrorMessage } from "../core/redact.js";

export const LOGIN_STATUS_TIMEOUT_MS = 10_000;
export const USAGE_TIMEOUT_MS = 20_000;
export const LOGIN_URL_WAIT_MS = 20_000;
export const LOGIN_TOTAL_TIMEOUT_MS = 5 * 60 * 1000;
export const KILL_ESCALATION_MS = 1_500;
export const DEFAULT_PRINT_TIMEOUT_MS = 5 * 60 * 1000;
const COMMAND_OUTPUT_LIMIT_BYTES = 1_048_576;

export interface CommandRunOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxOutputCharacters?: number;
}

export interface CommandRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
}

function trySignal(target: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch {
    return false;
  }
}

/** Signal the whole POSIX process group when available, then fall back to the direct child. */
export function terminateChild(child: ChildProcess | ChildProcessLike, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (process.platform !== "win32" && trySignal(-pid, signal)) {
    return;
  }
  trySignal(pid, signal);
}

export interface ChildProcessLike {
  readonly pid?: number | undefined;
}

/** Spawn detached on POSIX so timeouts and client aborts can terminate the entire process tree. */
export function spawnManaged(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdio: "ignore" | "pipe",
): ChildProcess {
  return spawn(binary, [...args], {
    env,
    stdio: [stdio, "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

function appendBounded(current: string, chunk: string, limitCharacters: number): string {
  if (current.length >= limitCharacters) {
    return current;
  }
  return current + chunk;
}

/** Run a short-lived agy subcommand with hard timeout and bounded, unredacted raw capture. */
export function runCommand(
  binary: string,
  args: readonly string[],
  options: CommandRunOptions,
): Promise<CommandRunResult> {
  const deferred = Promise.withResolvers<CommandRunResult>();
  const limit = options.maxOutputCharacters ?? COMMAND_OUTPUT_LIMIT_BYTES;
  const child = spawn(binary, [...args], {
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let settled = false;
  let escalation: NodeJS.Timeout | null = null;

  const finish = (result: CommandRunResult): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timeout);
    if (escalation !== null) {
      clearTimeout(escalation);
    }
    deferred.resolve(result);
  };

  const timeout = setTimeout(() => {
    timedOut = true;
    terminateChild(child, "SIGTERM");
    escalation = setTimeout(() => terminateChild(child, "SIGKILL"), KILL_ESCALATION_MS);
  }, options.timeoutMs);

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout = appendBounded(stdout, chunk, limit);
  });
  child.stderr.on("data", (chunk: string) => {
    stderr = appendBounded(stderr, chunk, limit);
  });
  child.on("error", (error: Error) => {
    finish({
      exitCode: null,
      signal: null,
      stdout,
      stderr,
      timedOut,
      spawnError: redactedErrorMessage(error, 300),
    });
  });
  child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
    finish({ exitCode, signal, stdout, stderr, timedOut, spawnError: null });
  });
  return deferred.promise;
}
