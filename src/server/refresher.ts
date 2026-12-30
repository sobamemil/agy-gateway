import { redactAndTrim, redactedErrorMessage } from "../core/redact.js";
import type {
  Account,
  AccountStatus,
  AgyErrorKind,
  RefreshAllResult,
  RefreshResult,
} from "../core/types.js";
import type { GatewayStore } from "../store/db.js";
import type { LoginRunnerLike } from "../cli/login-flow.js";

function isProtectedStatus(status: AccountStatus): boolean {
  return status === "paused" || status === "disabled" || status === "tos_error";
}

function statusAfterUsageFailure(currentStatus: AccountStatus, kind: AgyErrorKind): AccountStatus | undefined {
  if (isProtectedStatus(currentStatus)) {
    return currentStatus;
  }
  switch (kind) {
    case "authentication":
    case "validation_required": {
      return "needs_login";
    }
    case "tos_violation": {
      return "tos_error";
    }
    case "rate_limit":
    case "transient": {
      return undefined;
    }
    case "unknown": {
      return currentStatus === "needs_login" ? currentStatus : "ok";
    }
  }
}

function statusAfterSuccess(currentStatus: AccountStatus): AccountStatus {
  return isProtectedStatus(currentStatus) ? currentStatus : "ok";
}

function statusAfterLoginFailure(currentStatus: AccountStatus, kind?: AgyErrorKind): AccountStatus | undefined {
  if (isProtectedStatus(currentStatus)) {
    return currentStatus;
  }
  if (kind === "tos_violation") {
    return "tos_error";
  }
  if (kind === "transient" || kind === "rate_limit") {
    return undefined;
  }
  return "needs_login";
}

/**
 * Single-flight account refresh service. Periodic polls and manual API refreshes share the
 * same per-account in-flight promise, so the agy CLI is never polled concurrently for one account.
 */
export class AccountRefresher {
  private readonly inFlight = new Map<string, Promise<RefreshResult>>();
  private readonly store: GatewayStore;
  private readonly runner: LoginRunnerLike;
  private readonly clock: () => number;

  constructor(store: GatewayStore, runner: LoginRunnerLike, clock: () => number = Date.now) {
    this.store = store;
    this.runner = runner;
    this.clock = clock;
  }

  refreshAccount(accountId: string): Promise<RefreshResult> {
    const running = this.inFlight.get(accountId);
    if (running !== undefined) {
      return running;
    }
    const task = this.performRefresh(accountId).finally(() => {
      this.inFlight.delete(accountId);
    });
    this.inFlight.set(accountId, task);
    return task;
  }

  async refreshAll(accountFilter: (account: Account) => boolean = () => true): Promise<RefreshAllResult> {
    const accounts = this.store.listAccounts().filter(accountFilter);
    const results = await Promise.all(accounts.map((account) => this.refreshAccount(account.id)));
    return { ok: results.every((result) => result.ok), results };
  }

  isRefreshing(accountId: string): boolean {
    return this.inFlight.has(accountId);
  }

  private async performRefresh(accountId: string): Promise<RefreshResult> {
    const account = this.store.getAccount(accountId);
    if (account === null) {
      return { accountId, ok: false, account: null, error: "Account not found." };
    }
    try {
      return await this.runRefresh(account);
    } catch (error) {
      return { accountId, ok: false, account: this.store.getAccount(accountId), error: redactedErrorMessage(error, 300) };
    }
  }

  private async runRefresh(account: Account): Promise<RefreshResult> {
    const login = await this.runner.checkLoginStatus(account);
    const nowMs = this.clock();
    const nowIso = new Date(nowMs).toISOString();
    if (!login.loggedIn) {
      const summary = redactAndTrim(login.summary, 300);
      const updated = this.store.saveUsageRefresh(
        account.id,
        {
          status: statusAfterLoginFailure(account.status, login.kind),
          statusReason: summary,
          lastRefreshAt: nowIso,
          lastError: summary,
        },
        nowIso,
      );
      return { accountId: account.id, ok: false, account: updated, error: summary };
    }
    const usage = await this.runner.fetchUsage(account, nowMs);
    if (usage.ok) {
      const updated = this.store.saveUsageRefresh(
        account.id,
        {
          email: login.email ?? undefined,
          status: statusAfterSuccess(account.status),
          statusReason: null,
          quota: usage.snapshot,
          lastRefreshAt: nowIso,
          lastError: null,
        },
        nowIso,
      );
      return { accountId: account.id, ok: true, account: updated, error: null };
    }
    const summary = redactAndTrim(usage.error, 300);
    const updated = this.store.saveUsageRefresh(
      account.id,
      {
        email: login.email ?? undefined,
        status: statusAfterUsageFailure(account.status, usage.kind),
        statusReason: summary,
        lastRefreshAt: nowIso,
        lastError: summary,
      },
      nowIso,
    );
    return { accountId: account.id, ok: false, account: updated, error: summary };
  }
}
