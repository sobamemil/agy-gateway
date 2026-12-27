import { MODEL_CATALOG } from "../core/openai-format.js";
import { hasProxyAuth, maskProxyUrl } from "../core/redact.js";
import { computeEffectiveRemainingPct, isCoolingDown } from "../core/router.js";
import { APP_NAME, APP_VERSION, type Account, type AccountStatus } from "../core/types.js";
import type { GatewayContext } from "./context.js";

export interface AccountView extends Account {
  readonly hasProxyAuth: boolean;
  readonly activeConcurrency: number;
  readonly cooling: boolean;
  readonly refreshing: boolean;
  readonly effectiveRemaining: { readonly gemini: number | null; readonly thirdParty: number | null };
}

export function decorateAccount(
  ctx: GatewayContext,
  account: Account,
  nowMs: number = ctx.clock(),
  concurrency: ReadonlyMap<string, number> = ctx.tracker.snapshot(nowMs),
): AccountView {
  return {
    ...account,
    proxyUrl: maskProxyUrl(account.proxyUrl),
    hasProxyAuth: hasProxyAuth(account.proxyUrl),
    activeConcurrency: concurrency.get(account.id) ?? 0,
    cooling: isCoolingDown(account, nowMs),
    refreshing: ctx.refresher.isRefreshing(account.id),
    effectiveRemaining: {
      gemini: computeEffectiveRemainingPct(account.quota, "gemini"),
      thirdParty: computeEffectiveRemainingPct(account.quota, "3p"),
    },
  };
}

export function decorateAll(ctx: GatewayContext): AccountView[] {
  const nowMs = ctx.clock();
  const concurrency = ctx.tracker.snapshot(nowMs);
  return ctx.store.listAccounts().map((account) => decorateAccount(ctx, account, nowMs, concurrency));
}

function emptyStatusCounts(): Record<AccountStatus, number> {
  return { ok: 0, paused: 0, disabled: 0, needs_login: 0, tos_error: 0, error: 0 };
}

export function buildOverview(ctx: GatewayContext): Record<string, unknown> {
  const nowMs = ctx.clock();
  const accounts = ctx.store.listAccounts();
  const statusCounts = accounts.reduce<Record<AccountStatus, number>>((counts, account) => {
    counts[account.status] += 1;
    return counts;
  }, emptyStatusCounts());
  const dayStart = new Date(nowMs);
  dayStart.setUTCHours(0, 0, 0, 0);
  return {
    ok: true,
    name: APP_NAME,
    version: APP_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    uptimeMs: Math.max(0, nowMs - ctx.config.startedAtMs),
    agyBin: ctx.runner.binary,
    host: ctx.config.host,
    port: ctx.config.port,
    authEnabled: Boolean(ctx.config.authToken),
    modelsCount: MODEL_CATALOG.length,
    accounts: {
      total: accounts.length,
      ok: statusCounts.ok,
      paused: statusCounts.paused,
      disabled: statusCounts.disabled,
      needsLogin: statusCounts.needs_login,
      tosError: statusCounts.tos_error,
      error: statusCounts.error,
      cooling: accounts.filter((account) => isCoolingDown(account, nowMs)).length,
      exhaustedGemini: accounts.filter((account) => computeEffectiveRemainingPct(account.quota, "gemini") === 0).length,
      exhaustedThirdParty: accounts.filter((account) => computeEffectiveRemainingPct(account.quota, "3p") === 0).length,
    },
    activeRequests: ctx.tracker.total(nowMs),
    loginSessions: ctx.logins.count(),
    requestsToday: ctx.store.getLogTotalsSince(dayStart.toISOString()),
    settings: ctx.store.getSettings(),
    poller: ctx.poller.status(),
    stickyCache: ctx.sessions.getStats(),
    warmServers: ctx.warm.getStats(),
  };
}
