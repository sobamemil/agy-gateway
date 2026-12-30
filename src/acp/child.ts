import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { buildIsolatedEnv, resolveAgyBinary } from "../cli/agy-env.js";
import { homeForLaunch } from "../cli/isolated-home.js";
import { resolveRoutingBucket } from "../core/quota.js";
import { redactAndTrim, redactedErrorMessage } from "../core/redact.js";
import type { AgyErrorClassification, RoutingBucket } from "../core/types.js";
import { loadRawProxyUrl, postAcpEvent, resolveAcpSelection, type AcpEventArgs } from "./daemon-client.js";
import { record, type Frame, type SessionState } from "./failover-core.js";
import { isIgnorablePipeError, parseJsonRecord } from "./protocol-normalize.js";
import type { SelectedAccount } from "./selection.js";

export type SessionLoadOpenResult =
  | { readonly kind: "current" }
  | { readonly kind: "switched"; readonly child: AcpChild }
  | { readonly kind: "rejected"; readonly detail: string };

const BOOTSTRAP_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE_MS = 1_500;
const STDERR_BYTES = 8 * 1024;

export interface ProxyOptions {
  readonly bucket: RoutingBucket;
  readonly extraArgs: readonly string[];
  readonly legacyModels: boolean;
  readonly failover: boolean;
  readonly authToken: string | null;
  readonly gatewayUrl: { readonly baseUrl: string; readonly loopback: boolean };
  readonly dbPath: string;
}

export function guardPipe(stream: Writable, label: string): void {
  stream.on("error", (error: unknown) => {
    if (!isIgnorablePipeError(error)) {
      process.stderr.write(`[agy-gateway-acp] ${label} stream error: ${redactedErrorMessage(error, 200)}\n`);
    }
  });
}

export function writeLine(target: Writable, line: string, source?: NodeJS.ReadableStream): void {
  if (!target.writable || target.write(line + "\n") || !source || target.listenerCount("drain") > 0) {
    return;
  }
  source.pause();
  const resume = () => {
    target.off("close", resume);
    target.off("drain", resume);
    target.off("error", resume);
    source.resume();
  };
  target.once("close", resume);
  target.once("error", resume);
  target.once("drain", resume);
}

export class AcpChild {
  readonly closed: Promise<number>;
  readonly process: ChildProcess;
  readonly startedAt = Date.now();
  private telemetry: Promise<boolean>;
  private activePromptId?: string | number;
  private released = false;
  private tail = Buffer.alloc(0);
  private handshake?: { id: string; response: PromiseWithResolvers<Frame> };

  private constructor(
    readonly accountId: string,
    private readonly event: (args: Omit<AcpEventArgs, "sessionId" | "accountId">) => Promise<boolean>,
    private readonly options: ProxyOptions,
    env: NodeJS.ProcessEnv,
    onLine: (line: string, child: AcpChild) => void,
  ) {
    const child = spawn(resolveAgyBinary(), ["--no-server", "acp", ...options.extraArgs], {
      env, stdio: "pipe",
    });
    this.process = child;
    if (child.stdin) {
      guardPipe(child.stdin, "child stdin");
    }
    this.telemetry = new Promise(resolve => {
      child.once("spawn", () => resolve(event({
        event: "session_start", bucket: options.bucket, pid: process.pid, exitCode: null,
      })));
      child.once("error", error => {
        process.stderr.write(`[agy-gateway-acp] failed to start agy: ${redactedErrorMessage(error)}\n`);
        resolve(false);
      });
    });
    this.closed = new Promise(resolve => {
      child.once("close", code => {
        this.handshake?.response.reject(new Error("Replacement exited during setup."));
        resolve(child.pid === undefined ? 1 : code ?? 1);
      });
    });
    child.stderr?.on("data", (data: Buffer) => {
      this.tail = Buffer.concat([this.tail, data.subarray(-STDERR_BYTES)]).subarray(-STDERR_BYTES);
      process.stderr.write(data);
    });
    if (child.stdout) {
      const output = createInterface({ input: child.stdout, terminal: false });
      output.on("line", line => {
        if (this.handshake) {
          this.handleHandshake(line);
        } else {
          onLine(line, this);
        }
      });
      output.on("error", () => this.stop());
    }
  }

  private static async spawnForSelection(
    options: ProxyOptions,
    account: SelectedAccount,
    sessionId: string,
    excluded: readonly string[],
    signal: AbortSignal,
    onLine: (line: string, child: AcpChild) => void,
  ): Promise<AcpChild> {
    const { gatewayUrl, authToken, bucket, dbPath } = options;
    const event = (args: Omit<AcpEventArgs, "sessionId" | "accountId">) =>
      postAcpEvent(gatewayUrl.baseUrl, { ...args, sessionId, accountId: account.id }, authToken);
    try {
      signal.throwIfAborted();
      if (!account.mode) {
        throw new Error("Gateway daemon returned no account mode.");
      }
      if (excluded.includes(account.id)) {
        throw new Error("Daemon selected an excluded account.");
      }
      const proxy = await loadRawProxyUrl(dbPath, account.id, account.proxyUrl, account.hasProxyAuth);
      if (!proxy.ok) {
        throw new Error(proxy.error);
      }
      signal.throwIfAborted();
      const env = buildIsolatedEnv({ ...account, homePath: homeForLaunch(account), proxyUrl: proxy.proxyUrl });
      return new AcpChild(account.id, event, options, env, onLine);
    } catch (error) {
      await event({ event: "session_release", bucket, exitCode: null });
      throw error;
    }
  }

  static async open(
    options: ProxyOptions, excluded: readonly string[], model: string | undefined,
    signal: AbortSignal, onLine: (line: string, child: AcpChild) => void,
  ): Promise<AcpChild> {
    signal.throwIfAborted();
    const { gatewayUrl, authToken, bucket } = options;
    const sessionId = randomUUID();
    const selection = await resolveAcpSelection(gatewayUrl, bucket, sessionId, authToken, excluded, model);
    if (!selection.ok) {
      const retry = selection.retryAfterMs ? ` Retry after about ${Math.ceil(selection.retryAfterMs / 1000)}s.` : "";
      throw new Error(redactAndTrim(selection.detail, 400) + retry);
    }
    return AcpChild.spawnForSelection(options, selection.account, sessionId, excluded, signal, onLine);
  }

  static async openForSessionLoad(
    options: ProxyOptions,
    resumeSessionId: string,
    currentAccountId: string,
    model: string | undefined,
    signal: AbortSignal,
    onLine: (line: string, child: AcpChild) => void,
  ): Promise<SessionLoadOpenResult> {
    signal.throwIfAborted();
    const { gatewayUrl, authToken, bucket } = options;
    const leaseId = randomUUID();
    const selection = await resolveAcpSelection(gatewayUrl, bucket, leaseId, authToken, [], model, {
      resumeSessionId,
      currentAccountId,
    });
    if (!selection.ok) {
      if (selection.reason === "session_not_found") {
        return { kind: "current" };
      }
      const retry = selection.retryAfterMs ? ` Retry after about ${Math.ceil(selection.retryAfterMs / 1000)}s.` : "";
      return { kind: "rejected", detail: redactAndTrim(selection.detail, 400) + retry };
    }
    if (selection.alreadySelected || selection.account.id === currentAccountId) {
      if (selection.reserved && selection.sessionId) {
        await postAcpEvent(
          gatewayUrl.baseUrl,
          { event: "session_release", sessionId: selection.sessionId, accountId: selection.account.id, bucket, exitCode: null },
          authToken,
        );
      }
      return { kind: "current" };
    }
    const child = await AcpChild.spawnForSelection(options, selection.account, leaseId, [], signal, onLine);
    return { kind: "switched", child };
  }

  // Serialize lifecycle messages per child without delaying either side of the prompt stream.
  startTurn(id: unknown): void {
    if (this.activePromptId !== undefined || (typeof id !== "string" && typeof id !== "number")) {
      return;
    }
    this.activePromptId = id;
    this.telemetry = this.telemetry.then(() => this.event({
      event: "turn_start", bucket: this.options.bucket, pid: process.pid, exitCode: null,
    }));
  }

  endTurn(id: unknown = this.activePromptId): void {
    if (id === undefined || this.activePromptId !== id) {
      return;
    }
    this.activePromptId = undefined;
    this.telemetry = this.telemetry.then(() => this.event({
      event: "turn_end", bucket: this.options.bucket, pid: process.pid, exitCode: null,
    }));
  }

  resetDiagnostics(): void {
    this.tail = Buffer.alloc(0);
  }

  stderr(): string {
    return this.tail.toString("utf8");
  }

  send(line: string): void {
    const input = this.process.stdin;
    if (input) {
      writeLine(input, line, process.stdin);
    }
  }

  stop(signal: NodeJS.Signals = "SIGTERM"): void {
    const child = this.process;
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      child.kill(signal);
      const timer = setTimeout(() => child.kill("SIGKILL"), TERMINATION_GRACE_MS);
      void this.closed.then(() => clearTimeout(timer));
    }
  }

  async report(failure: AgyErrorClassification, model: string | undefined, hops: number, release: boolean): Promise<void> {
    const bucket = resolveRoutingBucket(this.options.bucket, model ?? null);
    this.telemetry = this.telemetry.then(() => this.event({
      event: "account_error", bucket, model, errorKind: failure.kind, error: failure.summary,
      failoverAttempts: hops, releaseSession: release,
    }));
    const accepted = await this.telemetry;
    this.released = release && accepted;
    if (release && !accepted) {
      await this.release();
    }
  }

  private async release(): Promise<void> {
    this.released = await this.event({ event: "session_release", bucket: this.options.bucket, exitCode: null });
  }

  async finish(incomplete = false): Promise<number> {
    const code = await this.closed;
    this.endTurn();
    await this.telemetry;
    if (!this.released) {
      if (incomplete || this.process.pid === undefined) {
        await this.release();
      } else {
        await this.event({
          event: "session_end", bucket: this.options.bucket, exitCode: code,
          durationMs: Math.max(0, Date.now() - this.startedAt),
        });
      }
    }
    return code;
  }

  private handleHandshake(line: string): void {
    const frame = parseJsonRecord(line);
    const pending = this.handshake;
    if (!pending || !frame) {
      return;
    }
    if (frame.method !== undefined && frame.id !== undefined) {
      pending.response.reject(new Error("Replacement requested client interaction during setup."));
    } else if (frame.id === pending.id) {
      if (frame.error || !Object.hasOwn(frame, "result")) {
        pending.response.reject(new Error(redactedErrorMessage(record(frame.error).message)));
      } else {
        pending.response.resolve(record(frame.result));
      }
    }
  }

  private async withHandshake<T>(cancel: AbortSignal, run: (request: (method: string, params: Frame) => Promise<Frame>) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(BOOTSTRAP_TIMEOUT_MS)]);
    const abort = () => this.handshake?.response.reject(signal.reason);
    signal.addEventListener("abort", abort);
    const request = (method: string, params: Frame): Promise<Frame> => {
      signal.throwIfAborted();
      if (!this.process.stdin?.writable) {
        throw new Error("Replacement exited during setup.");
      }
      const id = "__agy_gw_" + randomUUID();
      const response = Promise.withResolvers<Frame>();
      this.handshake = { id, response };
      this.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return response.promise;
    };
    try {
      return await run(request);
    } finally {
      this.handshake = undefined;
      signal.removeEventListener("abort", abort);
    }
  }

  async initializeOnly(initializeParams: Frame | undefined, cancel: AbortSignal): Promise<void> {
    await this.withHandshake(cancel, async request => {
      await request("initialize", initializeParams ?? { protocolVersion: 1 });
    });
  }

  async bootstrap(state: SessionState, cancel: AbortSignal): Promise<string> {
    return this.withHandshake(cancel, async request => {
      await request("initialize", state.initializeParams ?? { protocolVersion: 1 });
      const { sessionId } = await request("session/new", state.sessionNewParams ?? {});
      if (typeof sessionId !== "string" || !sessionId) {
        throw new Error("Missing replacement session ID.");
      }
      for (const [configId, value] of [["model", state.currentModel], ["thought_level", state.currentThoughtLevel]]) {
        if (value) {
          await request("session/set_config_option", { sessionId, configId, value });
        }
      }
      if (state.currentMode) {
        await request("session/set_mode", { sessionId, modeId: state.currentMode });
      }
      return sessionId;
    });
  }
}
