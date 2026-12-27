import { redactedErrorMessage } from "../core/redact.js";
import type { Account } from "../core/types.js";
import type { GatewayStore } from "../store/db.js";
import type { AccountRefresher } from "./refresher.js";

export interface PollerStatus {
  readonly running: boolean;
  readonly ticking: boolean;
  readonly intervalSec: number;
  readonly lastRunAt: string | null;
  readonly nextRunAt: string | null;
  readonly lastError: string | null;
}

const MILLISECONDS_PER_SECOND = 1000;
const MINIMUM_POLL_INTERVAL_SECONDS = 5;

function isActivelyPolled(account: Account): boolean {
  return account.status === "ok" || account.status === "error";
}

/**
 * Adaptive periodic usage poller. The next timer is scheduled only after the current
 * tick finishes, so ticks can never overlap. Per-account single-flight lives in AccountRefresher.
 */
export class UsagePoller {
  private readonly refresher: AccountRefresher;
  private readonly store: GatewayStore;
  private readonly clock: () => number;
  private timer: NodeJS.Timeout | null = null;
  private currentTick: Promise<void> | null = null;
  private stopped = true;
  private lastRunAt: string | null = null;
  private nextRunAt: string | null = null;
  private lastError: string | null = null;

  constructor(refresher: AccountRefresher, store: GatewayStore, clock: () => number = Date.now) {
    this.refresher = refresher;
    this.store = store;
    this.clock = clock;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.scheduleNext();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    this.nextRunAt = null;
    if (this.currentTick !== null) {
      await this.currentTick;
    }
  }

  /** Re-read usagePollIntervalSec after settings change; a running tick reschedules itself. */
  reschedule(): void {
    if (this.stopped || this.currentTick !== null) {
      return;
    }
    this.scheduleNext();
  }

  runTickNow(): Promise<void> {
    return this.startTick();
  }

  status(): PollerStatus {
    return {
      running: !this.stopped,
      ticking: this.currentTick !== null,
      intervalSec: this.store.getSettings().usagePollIntervalSec,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
      lastError: this.lastError,
    };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(): void {
    this.clearTimer();
    const intervalSec = Math.max(MINIMUM_POLL_INTERVAL_SECONDS, this.store.getSettings().usagePollIntervalSec);
    const delayMs = intervalSec * MILLISECONDS_PER_SECOND;
    this.nextRunAt = new Date(this.clock() + delayMs).toISOString();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.startTick().catch((error: unknown) => {
        this.lastError = redactedErrorMessage(error, 300);
      });
    }, delayMs);
  }

  private startTick(): Promise<void> {
    if (this.stopped || this.currentTick !== null) {
      return this.currentTick ?? Promise.resolve();
    }
    const tick = this.executeTick().finally(() => {
      this.currentTick = null;
      this.lastRunAt = new Date(this.clock()).toISOString();
      if (!this.stopped) {
        this.scheduleNext();
      }
    });
    this.currentTick = tick;
    return tick;
  }

  private async executeTick(): Promise<void> {
    try {
      await this.refresher.refreshAll(isActivelyPolled);
      this.lastError = null;
    } catch (error) {
      this.lastError = redactedErrorMessage(error, 300);
    }
  }
}
