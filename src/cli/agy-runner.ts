import { spawn, type ChildProcessByStdio } from "node:child_process";
import { homedir } from "node:os";
import { createInterface, type Interface } from "node:readline";
import type { Readable } from "node:stream";
import {
  INITIAL_AGY_STREAM_STATE,
  consumeAgyStreamLine,
  type AgyStreamState,
  type AgyUsage,
  type EffortLevel,
} from "../core/openai-format.js";
import { classifyAgyError, parseUsageJson } from "../core/quota.js";
import { redactAndTrim, redactedErrorMessage } from "../core/redact.js";
import type { AgyErrorClassification, LoginStatusResult, UsageFetchResult } from "../core/types.js";
import { buildIsolatedEnv, buildPrintArgs, resolveAgyBinary, type AccountProcessTarget } from "./agy-env.js";
import { defaultAccountsRoot, defaultSandboxCwd, ensureSandboxCwd, homeForLaunch } from "./isolated-home.js";
import {
  DEFAULT_PRINT_TIMEOUT_MS,
  KILL_ESCALATION_MS,
  LOGIN_STATUS_TIMEOUT_MS,
  USAGE_TIMEOUT_MS,
  runCommand,
  terminateChild,
} from "./process-utils.js";

export { startInteractiveNoBrowserLogin } from "./login-flow.js";
export type { InteractiveLoginHandle, LoginFlowDependencies, LoginSubmitResult } from "./login-flow.js";
export { buildIsolatedEnv, buildPrintArgs, resolveAgyBinary } from "./agy-env.js";
export type { AccountProcessTarget } from "./agy-env.js";

const STDERR_CAPTURE_CHARACTERS = 262_144;
const ERROR_SUMMARY_CHARACTERS = 400;
const USAGE_OUTPUT_LIMIT_CHARACTERS = 2_097_152;
const MAX_TIMER_MS = 2_147_483_647;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000;
export const DEFAULT_WATCHDOG_TICK_MS = 1_000;
export const CLOCK_JUMP_THRESHOLD_MS = 5_000;

export interface AgyRunnerConfig {
  readonly binary?: string;
  readonly hostHome?: string;
  readonly accountsRoot?: string;
  readonly sandboxCwd?: string;
  readonly printTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly watchdogTickMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

export interface PrintStreamOptions {
  readonly model: string;
  readonly effort?: EffortLevel | null;
  readonly prompt: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly conversationId?: string | null;
  readonly serverMode?: "server" | "no-server";
  readonly idleTimeoutMs?: number;
  readonly watchdogTickMs?: number;
  readonly nowMs?: () => number;
  readonly onDelta?: (text: string) => void;
}

export interface PrintRunSuccess {
  readonly ok: true;
  readonly status: string;
  readonly text: string;
  readonly usage: AgyUsage;
  readonly exitCode: number | null;
  readonly conversationId: string | null;
  readonly divergentFinal: boolean;
}

export interface PrintRunFailure {
  readonly ok: false;
  readonly kind: AgyErrorClassification["kind"];
  readonly error: string;
  readonly exitCode: number | null;
  readonly emittedText: boolean;
  readonly malformedLines: number;
  readonly code?: string | null;
  readonly incompleteStream: boolean;
  readonly uncertainProgress?: boolean;
}

export type PrintRunResult = PrintRunSuccess | PrintRunFailure;
type PrintChild = ChildProcessByStdio<null, Readable, Readable>;

function appendBounded(current: string, chunk: string, limitChars: number): string {
  return current.length >= limitChars ? current : current + chunk;
}

function positiveOrDefault(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function printFailure(
  kind: PrintRunFailure["kind"],
  error: string,
  exitCode: number | null,
  emittedText: boolean,
  malformedLines: number,
  code: string | null = null,
  incompleteStream: boolean = false,
  uncertainProgress: boolean = false,
): PrintRunFailure {
  return {
    ok: false,
    kind,
    error: redactAndTrim(error, ERROR_SUMMARY_CHARACTERS),
    exitCode,
    emittedText,
    malformedLines,
    code,
    incompleteStream,
    uncertainProgress,
  };
}

class PrintStreamExecution {
  private readonly options: PrintStreamOptions;
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly child: PrintChild;
  private readonly lines: Interface;
  private readonly deferred = Promise.withResolvers<PrintRunResult>();
  private readonly timeout: NodeJS.Timeout;
  private readonly watchdog: NodeJS.Timeout | null;
  private state: AgyStreamState = INITIAL_AGY_STREAM_STATE;
  private stderrRaw = "";
  private emittedText = false;
  private timedOut = false;
  private idleTimedOut = false;
  private aborted = false;
  private callbackFailed = false;
  private settled = false;
  private lastActivityMs: number;
  private previousTickMs: number;
  private escalation: NodeJS.Timeout | null = null;

  constructor(runner: AgyRunner, account: AccountProcessTarget, options: PrintStreamOptions) {
    this.options = options;
    this.timeoutMs = Math.min(MAX_TIMER_MS, options.timeoutMs ?? runner.printTimeoutMs);
    this.idleTimeoutMs = Math.max(
      0,
      options.idleTimeoutMs ?? runner.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    );
    this.nowMs = options.nowMs ?? Date.now;
    const args = buildPrintArgs(options.model, options.effort ?? null, options.prompt, {
      conversationId: options.conversationId ?? null,
      serverMode: options.serverMode ?? "no-server",
      mode: "plan",
    });
    this.child = spawn(runner.binary, args, {
      env: runner.envFor(account),
      cwd: runner.sandboxCwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.timeout = setTimeout(() => this.handleTimeout(), this.timeoutMs);
    this.lastActivityMs = this.nowMs();
    this.previousTickMs = this.lastActivityMs;
    const tickMs = Math.max(1, Math.floor(options.watchdogTickMs ?? runner.watchdogTickMs));
    this.watchdog =
      this.idleTimeoutMs > 0 ? setInterval(() => this.handleWatchdogTick(), tickMs) : null;
  }

  execute(): Promise<PrintRunResult> {
    if (this.options.signal?.aborted === true) {
      this.abortChild();
    } else {
      this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
    }
    this.lines.on("line", (line: string) => this.handleLine(line));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrRaw = appendBounded(this.stderrRaw, chunk, STDERR_CAPTURE_CHARACTERS);
    });
    this.child.on("error", (error: Error) => {
      const message = `Failed to start agy: ${redactedErrorMessage(error, 200)}`;
      this.finish(printFailure("unknown", message, null, this.emittedText, this.state.malformedCount));
    });
    this.child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
      this.finish(this.classifyExit(exitCode, signal));
    });
    return this.deferred.promise;
  }

  private readonly onAbort = (): void => {
    this.abortChild();
  };

  private markActivity(): void {
    this.lastActivityMs = this.nowMs();
  }

  private handleWatchdogTick(): void {
    const now = this.nowMs();
    const sinceTick = now - this.previousTickMs;
    this.previousTickMs = now;
    if (sinceTick > CLOCK_JUMP_THRESHOLD_MS || sinceTick < 0) {
      // Host sleep / forward or backward NTP jump: rebase the silence clock instead of false-killing.
      this.lastActivityMs = now;
      return;
    }
    if (this.settled || this.idleTimedOut || now - this.lastActivityMs <= this.idleTimeoutMs) {
      return;
    }
    this.idleTimedOut = true;
    terminateChild(this.child, "SIGTERM");
    this.escalateToKill();
  }

  private handleLine(line: string): void {
    if (this.settled || this.aborted || this.idleTimedOut || this.timedOut || this.callbackFailed) {
      return;
    }
    const consumed = consumeAgyStreamLine(this.state, line);
    this.state = consumed.state;
    if (consumed.progress) {
      this.markActivity();
    }
    for (const signal of consumed.signals) {
      if (
        signal.kind !== "delta" ||
        this.settled ||
        this.aborted ||
        this.idleTimedOut ||
        this.timedOut ||
        this.callbackFailed ||
        this.options.onDelta === undefined
      ) {
        continue;
      }
      // emittedText means client-visible output. Non-streaming calls never flush deltas to the client.
      this.emittedText = true;
      try {
        this.options.onDelta(signal.text);
      } catch {
        this.callbackFailed = true;
        this.abortChild();
      }
    }
  }

  private escalateToKill(): void {
    if (this.escalation === null) {
      this.escalation = setTimeout(() => terminateChild(this.child, "SIGKILL"), KILL_ESCALATION_MS);
    }
  }

  private handleTimeout(): void {
    this.timedOut = true;
    terminateChild(this.child, "SIGTERM");
    this.escalateToKill();
  }

  private abortChild(): void {
    this.aborted = true;
    terminateChild(this.child, "SIGTERM");
    this.escalateToKill();
  }

  private cleanup(): void {
    clearTimeout(this.timeout);
    if (this.watchdog !== null) {
      clearInterval(this.watchdog);
    }
    if (this.escalation !== null) {
      clearTimeout(this.escalation);
    }
    this.options.signal?.removeEventListener("abort", this.onAbort);
    this.lines.close();
  }

  private finish(result: PrintRunResult): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.cleanup();
    this.deferred.resolve(result);
  }

  private classifyExit(exitCode: number | null, signal: NodeJS.Signals | null): PrintRunResult {
    const malformed = this.state.malformedCount;
    const partialText = this.state.text.length > 0 || (this.state.resultResponse ?? "").length > 0;
    const uncertainProgress =
      this.aborted ||
      this.idleTimedOut ||
      this.timedOut ||
      this.callbackFailed ||
      this.emittedText ||
      partialText ||
      this.state.sawInit ||
      this.state.hasResult;
    if (this.aborted) {
      return printFailure("transient", "Request cancelled by client.", exitCode, this.emittedText, malformed, null, true, true);
    }
    if (this.idleTimedOut) {
      return printFailure(
        "transient",
        `agy stream idle timeout after ${this.idleTimeoutMs} ms.`,
        exitCode,
        this.emittedText,
        malformed,
        "stream_idle_timeout",
        true,
        true,
      );
    }
    if (this.timedOut) {
      return printFailure("transient", `agy timed out after ${this.timeoutMs} ms.`, exitCode, this.emittedText, malformed, null, true, true);
    }
    const rawErrorText = [
      this.state.rawErrorMessage ?? "",
      this.state.resultError ?? "",
      this.state.resultResponse ?? "",
      this.stderrRaw,
    ]
      .join("\n")
      .trim();
    if (exitCode === 0 && signal === null && !this.state.hasResult) {
      if (rawErrorText.length > 0) {
        const classification = classifyAgyError(rawErrorText, exitCode);
        if (classification.kind !== "unknown" || this.state.errorMessage !== null) {
          const errorCode = partialText && classification.kind === "transient" ? "incomplete_stream" : null;
          return printFailure(
            classification.kind,
            classification.summary,
            exitCode,
            this.emittedText,
            malformed,
            errorCode,
            true,
            uncertainProgress,
          );
        }
      }
      if (partialText) {
        return printFailure(
          "transient",
          "agy exited without a terminal result event after partial output.",
          exitCode,
          this.emittedText,
          malformed,
          "incomplete_stream",
          true,
          true,
        );
      }
      return printFailure(
        "unknown",
        "agy completed without a result or response.",
        exitCode,
        false,
        malformed,
        null,
        true,
        uncertainProgress,
      );
    }
    const missingResult = !this.state.hasResult;
    const failed =
      exitCode !== 0 ||
      signal !== null ||
      this.state.errorMessage !== null ||
      missingResult ||
      this.state.resultStatus !== "SUCCESS" ||
      this.state.resultError !== null;
    if (failed) {
      const classification = classifyAgyError(rawErrorText, exitCode);
      const suffix = signal === null ? "" : ` (signal ${signal})`;
      const error =
        rawErrorText.length > 0 ? classification.summary : `agy exited with code ${exitCode ?? "unknown"}${suffix}`;
      const incompleteCode = missingResult && exitCode === 0 && signal === null ? "incomplete_stream" : null;
      return printFailure(
        classification.kind,
        error,
        exitCode,
        this.emittedText,
        malformed,
        incompleteCode,
        missingResult,
        uncertainProgress,
      );
    }
    const finalText = this.state.text.length > 0 ? this.state.text : (this.state.resultResponse ?? "");
    return {
      ok: true,
      status: this.state.resultStatus ?? "SUCCESS",
      text: finalText,
      usage: this.state.usage,
      exitCode,
      conversationId: this.state.conversationId,
      divergentFinal: this.state.divergentFinal,
    };
  }
}

const LOGIN_STATUS_ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const LOGIN_STATUS_IDENTITY_PATTERN = /Signed in as\s+([^\s()]+@[^\s()]+)(?:\s*\(([^)]+)\))?/i;

export function parseLoginStatusIdentity(stdout: string): { readonly email: string | null; readonly authLabel: string | null } {
  const clean = stdout.replace(LOGIN_STATUS_ANSI_PATTERN, "").trim();
  const match = LOGIN_STATUS_IDENTITY_PATTERN.exec(clean);
  if (match === null) {
    return { email: null, authLabel: null };
  }
  const email = (match[1] ?? "").trim().replace(/\.+$/, "").toLowerCase();
  const authLabel = (match[2] ?? "").trim();
  return {
    email: email.length > 0 ? email : null,
    authLabel: authLabel.length > 0 ? authLabel : null,
  };
}

export class AgyRunner {
  readonly binary: string;
  readonly hostHome: string;
  readonly accountsRoot: string;
  readonly sandboxCwd: string;
  readonly printTimeoutMs: number;
  readonly streamIdleTimeoutMs: number | null;
  readonly watchdogTickMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(config: AgyRunnerConfig = {}) {
    this.hostHome = config.hostHome ?? homedir();
    this.baseEnv = config.baseEnv ?? process.env;
    this.binary = config.binary ?? resolveAgyBinary(this.baseEnv, this.hostHome);
    this.accountsRoot = config.accountsRoot ?? defaultAccountsRoot(this.hostHome);
    this.sandboxCwd = ensureSandboxCwd(config.sandboxCwd ?? defaultSandboxCwd(this.hostHome));
    this.watchdogTickMs = positiveOrDefault(config.watchdogTickMs, DEFAULT_WATCHDOG_TICK_MS);
    this.streamIdleTimeoutMs =
      config.streamIdleTimeoutMs !== undefined && Number.isFinite(config.streamIdleTimeoutMs) && config.streamIdleTimeoutMs > 0
        ? config.streamIdleTimeoutMs
        : null;
    const configuredTimeout = config.printTimeoutMs ?? Number(this.baseEnv.AGY_GATEWAY_REQUEST_TIMEOUT_MS);
    this.printTimeoutMs =
      Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : DEFAULT_PRINT_TIMEOUT_MS;
  }

  envFor(account: AccountProcessTarget): NodeJS.ProcessEnv {
    const homePath = homeForLaunch(account, this);
    return buildIsolatedEnv({ ...account, homePath }, this.baseEnv);
  }

  async checkLoginStatus(account: AccountProcessTarget): Promise<LoginStatusResult> {
    const result = await runCommand(this.binary, ["login", "--status"], {
      env: this.envFor(account),
      timeoutMs: LOGIN_STATUS_TIMEOUT_MS,
      maxOutputCharacters: 65_536,
    });
    if (result.spawnError !== null) {
      return {
        loggedIn: false,
        exitCode: null,
        kind: result.spawnError.includes("ENOENT") ? "unknown" : "transient",
        summary: redactAndTrim(`Failed to start agy: ${result.spawnError}`, 300),
      };
    }
    if (result.timedOut) {
      return { loggedIn: false, exitCode: result.exitCode, kind: "transient", summary: "agy login --status timed out." };
    }
    if (result.exitCode === 0) {
      const identity = parseLoginStatusIdentity(`${result.stdout}\n${result.stderr}`);
      return {
        loggedIn: true,
        exitCode: 0,
        email: identity.email,
        authLabel: identity.authLabel,
        summary: "Signed in.",
      };
    }
    const combined = `${result.stderr}\n${result.stdout}`.trim();
    const classified = classifyAgyError(combined, result.exitCode);
    const kind =
      classified.kind === "transient" ||
      classified.kind === "rate_limit" ||
      classified.kind === "tos_violation" ||
      classified.kind === "validation_required"
        ? classified.kind
        : "authentication";
    const fallback = `Not signed in (exit code ${result.exitCode ?? "unknown"}).`;
    return {
      loggedIn: false,
      exitCode: result.exitCode,
      kind,
      summary: combined.length > 0 ? redactAndTrim(combined, 300) : fallback,
    };
  }

  async fetchUsage(account: AccountProcessTarget, nowMs: number = Date.now()): Promise<UsageFetchResult> {
    const result = await runCommand(this.binary, ["usage", "--json"], {
      env: this.envFor(account),
      timeoutMs: USAGE_TIMEOUT_MS,
      maxOutputCharacters: USAGE_OUTPUT_LIMIT_CHARACTERS,
    });
    if (result.spawnError !== null) {
      return { ok: false, kind: "unknown", error: redactAndTrim(`Failed to start agy: ${result.spawnError}`, 300) };
    }
    if (result.timedOut) {
      return { ok: false, kind: "transient", error: "agy usage --json timed out." };
    }
    if (result.exitCode !== 0) {
      const classification = classifyAgyError(`${result.stderr}\n${result.stdout}`, result.exitCode);
      return { ok: false, kind: classification.kind, error: classification.summary };
    }
    const parsed = parseUsageJson(result.stdout, nowMs);
    if (!parsed.ok) {
      return { ok: false, kind: "unknown", error: redactAndTrim(`Invalid agy usage output: ${parsed.error}`, 300) };
    }
    return { ok: true, snapshot: parsed.snapshot };
  }

  runPrintStream(account: AccountProcessTarget, options: PrintStreamOptions): Promise<PrintRunResult> {
    return new PrintStreamExecution(this, account, options).execute();
  }
}
