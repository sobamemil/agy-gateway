import { redactAndTrim } from "../core/redact.js";
import type { AccountMode } from "../core/types.js";
import type { AccountProcessTarget } from "./agy-env.js";
import { runCommand } from "./process-utils.js";

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const STATUS_TIMEOUT_MS = 4_000;
const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 5_000;
const FAILED_START_BACKOFF_MS = 60_000;
const COLD_MARK_BACKOFF_MS = 30_000;

export interface WarmAccount {
  readonly id: string;
  readonly mode: AccountMode;
  readonly homePath: string;
  readonly proxyUrl: string | null;
}

export interface WarmServerRunner {
  readonly binary: string;
  envFor(account: AccountProcessTarget): NodeJS.ProcessEnv;
}

export interface WarmServerManagerOptions {
  readonly runner: WarmServerRunner;
  readonly idleTimeoutMs?: number;
  readonly statusTimeoutMs?: number;
  readonly startTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly clock?: () => number;
}

interface WarmAccountState {
  account: WarmAccount;
  runningAccount: WarmAccount | null;
  status: "cold" | "starting" | "active";
  inFlight: number;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | null;
  startPromise: Promise<boolean> | null;
  stopPromise: Promise<void> | null;
  retryAfterMs: number | null;
  pendingProxyRestart: boolean;
  pendingStop: boolean;
  everStarted: boolean;
  disposed: boolean;
}

export interface WarmServerStats {
  readonly active: number;
  readonly starting: number;
  readonly tracked: number;
  readonly idleTimeoutMs: number;
}

/**
 * Idle-timeout warm `agy server` manager for ISOLATED accounts only.
 * Host-mode accounts are never inspected, started, or stopped so the user's own host server is untouched.
 */
export class WarmServerManager {
  private readonly runner: WarmServerRunner;
  private readonly idleTimeoutMs: number;
  private readonly statusTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly clock: () => number;
  private readonly states = new Map<string, WarmAccountState>();

  constructor(options: WarmServerManagerOptions) {
    this.runner = options.runner;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.statusTimeoutMs = options.statusTimeoutMs ?? STATUS_TIMEOUT_MS;
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? STOP_TIMEOUT_MS;
    this.clock = options.clock ?? Date.now;
  }

  /** Return true when the caller should use `--server`; increments the account's in-flight count. */
  async ensureWarm(account: WarmAccount): Promise<boolean> {
    if (account.mode !== "isolated") {
      return false;
    }
    for (;;) {
      const state = this.getOrCreate(account);
      if (state.stopPromise !== null) {
        await state.stopPromise;
        continue;
      }
      if (state.disposed) {
        return false;
      }
      if (state.status === "active") {
        if (state.runningAccount?.proxyUrl !== account.proxyUrl) {
          if (state.inFlight > 0) {
            state.pendingProxyRestart = true;
            return false;
          }
          await this.requestStop(state);
          continue;
        }
        state.inFlight += 1;
        this.touch(state);
        return true;
      }
      // A cold state with a still-tracked running server must be stopped before a restart.
      if (state.runningAccount !== null) {
        if (state.inFlight === 0 && state.stopPromise === null) {
          void this.requestStop(state);
        }
        return false;
      }
      if (state.startPromise !== null) {
        const started = await state.startPromise;
        if (!started) {
          return false;
        }
        continue;
      }
      const nowMs = this.clock();
      if (state.retryAfterMs !== null && nowMs < state.retryAfterMs) {
        return false;
      }
      if (!(await this.startWarmServer(state))) {
        return false;
      }
    }
  }

  /** Mark one use complete and (re)arm the idle stop timer. */
  release(accountId: string): void {
    const state = this.states.get(accountId);
    if (state === undefined) {
      return;
    }
    state.inFlight = Math.max(0, state.inFlight - 1);
    if (state.inFlight === 0 && (state.pendingProxyRestart || state.pendingStop)) {
      state.pendingProxyRestart = false;
      state.pendingStop = false;
      void this.requestStop(state);
      return;
    }
    this.touch(state);
  }

  /** Pre-output `--server` failure: mark cold and stop the tracked server once idle. */
  markCold(accountId: string): void {
    const state = this.states.get(accountId);
    if (state === undefined) {
      return;
    }
    this.clearIdleTimer(state);
    state.status = "cold";
    state.retryAfterMs = this.clock() + COLD_MARK_BACKOFF_MS;
    state.pendingStop = true;
    if (state.inFlight === 0) {
      state.pendingStop = false;
      void this.requestStop(state);
    }
  }

  async stopAccount(accountId: string): Promise<void> {
    const state = this.states.get(accountId);
    if (state === undefined) {
      return;
    }
    state.disposed = true;
    await this.requestStop(state);
    if (this.states.get(accountId) === state) {
      this.states.delete(accountId);
    }
  }

  async stopAll(): Promise<void> {
    const ids = [...this.states.keys()];
    await Promise.allSettled(ids.map((id) => this.stopAccount(id)));
  }

  getStats(): WarmServerStats {
    let active = 0;
    let starting = 0;
    for (const state of this.states.values()) {
      if (state.status === "active") {
        active += 1;
      } else if (state.status === "starting") {
        starting += 1;
      }
    }
    return { active, starting, tracked: this.states.size, idleTimeoutMs: this.idleTimeoutMs };
  }

  private getOrCreate(account: WarmAccount): WarmAccountState {
    const existing = this.states.get(account.id);
    if (existing !== undefined) {
      existing.account = account;
      return existing;
    }
    const created: WarmAccountState = {
      account,
      runningAccount: null,
      status: "cold",
      inFlight: 0,
      lastUsedAt: this.clock(),
      idleTimer: null,
      startPromise: null,
      stopPromise: null,
      retryAfterMs: null,
      pendingProxyRestart: false,
      pendingStop: false,
      everStarted: false,
      disposed: false,
    };
    this.states.set(account.id, created);
    return created;
  }

  private startWarmServer(state: WarmAccountState): Promise<boolean> {
    state.status = "starting";
    const startingAccount: WarmAccount = { ...state.account };
    const flow = this.startServer(startingAccount).then((started) => {
      if (this.states.get(startingAccount.id) === state && state.status === "starting") {
        if (started) {
          state.status = "active";
          state.runningAccount = startingAccount;
          state.everStarted = true;
          state.retryAfterMs = null;
        } else {
          state.status = "cold";
          state.runningAccount = null;
          state.retryAfterMs = this.clock() + FAILED_START_BACKOFF_MS;
        }
      }
      return started;
    });
    state.startPromise = flow;
    return flow.finally(() => {
      if (state.startPromise === flow) {
        state.startPromise = null;
      }
    });
  }

  private async startServer(account: WarmAccount): Promise<boolean> {
    const status = await this.runServerCommand(account, "status", this.statusTimeoutMs);
    if (status.ok && !/\binactive\b/i.test(`${status.output}`)) {
      return true;
    }
    const started = await this.runServerCommand(account, "start", this.startTimeoutMs);
    return started.ok;
  }

  private async runServerCommand(
    account: WarmAccount,
    command: "status" | "start" | "stop",
    timeoutMs: number,
  ): Promise<{ readonly ok: boolean; readonly output: string }> {
    try {
      const result = await runCommand(this.runner.binary, ["server", command], {
        env: this.runner.envFor({ homePath: account.homePath, proxyUrl: account.proxyUrl }),
        timeoutMs,
        maxOutputCharacters: 8_192,
      });
      const output = `${result.stdout}\n${result.stderr}`.trim();
      return { ok: result.spawnError === null && !result.timedOut && result.exitCode === 0, output: redactAndTrim(output, 200) };
    } catch {
      return { ok: false, output: "" };
    }
  }

  private touch(state: WarmAccountState): void {
    state.lastUsedAt = this.clock();
    this.clearIdleTimer(state);
    if (state.status !== "active" || state.inFlight > 0 || state.disposed || state.stopPromise !== null) {
      return;
    }
    const timer = setTimeout(() => {
      void this.handleIdleExpiry(state.account.id);
    }, this.idleTimeoutMs);
    timer.unref();
    state.idleTimer = timer;
  }

  private async handleIdleExpiry(accountId: string): Promise<void> {
    const state = this.states.get(accountId);
    if (state === undefined || state.disposed || state.status !== "active" || state.inFlight > 0) {
      return;
    }
    await this.requestStop(state);
  }

  /** Single serialized stop promise per account; concurrent callers share it. */
  private requestStop(state: WarmAccountState): Promise<void> {
    this.clearIdleTimer(state);
    if (state.stopPromise !== null) {
      return state.stopPromise;
    }
    let promise: Promise<void>;
    promise = this.performStop(state).finally(() => {
      if (state.stopPromise === promise) {
        state.stopPromise = null;
      }
    });
    state.stopPromise = promise;
    return promise;
  }

  private async performStop(state: WarmAccountState): Promise<void> {
    if (state.startPromise !== null) {
      await state.startPromise.catch(() => false);
    }
    const running = state.runningAccount;
    state.status = "cold";
    state.pendingProxyRestart = false;
    state.pendingStop = false;
    if (running !== null) {
      const stopped = await this.runServerCommand(running, "stop", this.stopTimeoutMs);
      if (stopped.ok && state.runningAccount === running) {
        state.runningAccount = null;
      }
    }
  }

  private clearIdleTimer(state: WarmAccountState): void {
    if (state.idleTimer !== null) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }
}
