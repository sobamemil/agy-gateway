export const APP_NAME = "agy-gateway";
export const APP_VERSION = "0.7.2";
export const DEFAULT_PORT = 2466;
export const LOOPBACK_HOST = "127.0.0.1";
export const DEFAULT_RESERVE_PCT = 10;
export const DEFAULT_MAX_CONCURRENT_PER_ACCOUNT = 2;
export const DEFAULT_COOLDOWN_MINUTES = 15;
export const DEFAULT_USAGE_POLL_INTERVAL_SECONDS = 300;
export const DEFAULT_STICKY_CACHE_TTL_MIN = 30;
export const DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 180;
export const MAX_FAILOVER_HOPS = 2;

export type AccountMode = "host" | "isolated";

export type AccountStatus =
  | "ok"
  | "paused"
  | "disabled"
  | "needs_login"
  | "tos_error"
  | "error";

export type RoutingPolicy = "auto" | "fill_first" | "reset_drain" | "highest_remaining";
export type ResolvedBucket = "gemini" | "3p";
export type RoutingBucket = ResolvedBucket | "auto";

export interface QuotaWindow {
  readonly remainingPct: number;
  readonly resetAt: string | null;
  readonly disabled: boolean;
}

export interface QuotaSnapshot {
  readonly gemini5h: QuotaWindow;
  readonly geminiWeekly: QuotaWindow;
  readonly thirdParty5h: QuotaWindow;
  readonly thirdPartyWeekly: QuotaWindow;
  readonly fetchedAt: string;
}

export interface Account {
  readonly id: string;
  readonly alias: string;
  readonly email: string | null;
  readonly planLabel: string | null;
  readonly mode: AccountMode;
  readonly homePath: string;
  readonly proxyUrl: string | null;
  readonly priority: number;
  readonly status: AccountStatus;
  readonly statusReason: string | null;
  readonly cooldownUntil: string | null;
  readonly cooldownStartedAt: string | null;
  readonly quota: QuotaSnapshot | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastUsedAt: string | null;
  readonly lastRefreshAt: string | null;
  readonly lastError: string | null;
  readonly requestCount: number;
}

export interface CreateAccountInput {
  readonly id: string;
  readonly alias: string;
  readonly email?: string | null;
  readonly planLabel?: string | null;
  readonly mode: AccountMode;
  readonly homePath: string;
  readonly proxyUrl: string | null;
  readonly status: AccountStatus;
  readonly statusReason: string | null;
  readonly quota: QuotaSnapshot | null;
  readonly createdAt: string;
}

export interface AccountUpdate {
  readonly alias?: string;
  readonly email?: string | null;
  readonly planLabel?: string | null;
  readonly proxyUrl?: string | null;
  readonly status?: AccountStatus;
  readonly statusReason?: string | null;
  readonly cooldownUntil?: string | null;
  readonly cooldownStartedAt?: string | null;
  readonly quota?: QuotaSnapshot | null;
  readonly lastUsedAt?: string | null;
  readonly lastRefreshAt?: string | null;
  readonly lastError?: string | null;
  readonly touchUpdatedAt?: boolean;
}

export interface Settings {
  readonly strategy: RoutingPolicy;
  readonly reservePct: number;
  readonly maxConcurrentPerAccount: number;
  readonly defaultCooldownMin: number;
  readonly usagePollIntervalSec: number;
  readonly preferEarlierReset: boolean;
  readonly stickyCacheEnabled: boolean;
  readonly stickyCacheTtlMin: number;
  readonly warmServerEnabled: boolean;
  readonly streamIdleTimeoutSec: number;
}

export const DEFAULT_SETTINGS: Settings = {
  strategy: "auto",
  reservePct: DEFAULT_RESERVE_PCT,
  maxConcurrentPerAccount: DEFAULT_MAX_CONCURRENT_PER_ACCOUNT,
  defaultCooldownMin: DEFAULT_COOLDOWN_MINUTES,
  usagePollIntervalSec: DEFAULT_USAGE_POLL_INTERVAL_SECONDS,
  preferEarlierReset: true,
  stickyCacheEnabled: true,
  stickyCacheTtlMin: DEFAULT_STICKY_CACHE_TTL_MIN,
  warmServerEnabled: true,
  streamIdleTimeoutSec: DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
};

export type RequestLogStatus =
  | "success"
  | "error"
  | "cancelled"
  | "rate_limited"
  | "acp_started"
  | "acp_ended"
  | "acp_exit";

export interface AttemptError {
  readonly accountId: string;
  readonly accountAlias: string;
  readonly kind: string;
  readonly message: string;
}

export interface RequestLog {
  readonly id: number;
  readonly requestId: string;
  readonly timestamp: string;
  readonly interface: string;
  readonly model: string | null;
  readonly bucket: string | null;
  readonly accountId: string | null;
  readonly accountAlias: string | null;
  readonly status: RequestLogStatus;
  readonly httpStatus: number | null;
  readonly latencyMs: number | null;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheReused: boolean;
  readonly failoverAttempts: number;
  readonly attemptErrors: readonly AttemptError[];
  readonly error: string | null;
}

export interface NewRequestLog {
  readonly requestId: string;
  readonly timestamp: string;
  readonly interface: string;
  readonly model: string | null;
  readonly bucket: string | null;
  readonly accountId: string | null;
  readonly accountAlias: string | null;
  readonly status: RequestLogStatus;
  readonly httpStatus: number | null;
  readonly latencyMs: number | null;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheReused?: boolean;
  readonly failoverAttempts: number;
  readonly attemptErrors: readonly AttemptError[];
  readonly error: string | null;
}

export type SelectionFailureReason =
  | "no_accounts"
  | "no_eligible_accounts"
  | "all_cooling_down"
  | "all_at_capacity"
  | "all_exhausted";

export interface SelectionSuccess {
  readonly ok: true;
  readonly account: Account;
  readonly reason: string;
  readonly bucket: ResolvedBucket;
  readonly effectiveRemainingPct: number | null;
  readonly unknownQuota: boolean;
}

export interface SelectionFailure {
  readonly ok: false;
  readonly reason: SelectionFailureReason;
  readonly retryAfterMs: number | null;
  readonly detail: string;
}

export type SelectionResult = SelectionSuccess | SelectionFailure;

export interface RouterInput {
  readonly accounts: readonly Account[];
  readonly activeConcurrency: ReadonlyMap<string, number>;
  readonly softConcurrency?: boolean;
  readonly openSessions?: ReadonlyMap<string, number>;
  readonly bucket: RoutingBucket;
  readonly policy: RoutingPolicy;
  readonly reservePct: number;
  readonly maxConcurrentPerAccount: number;
  readonly nowMs: number;
  readonly excludeAccountIds: ReadonlySet<string>;
  readonly preferredAccountId?: string | null;
  readonly preferEarlierReset?: boolean;
}

export type AgyErrorKind =
  | "rate_limit"
  | "tos_violation"
  | "validation_required"
  | "authentication"
  | "transient"
  | "unknown";

export type StickyErrorCode = "stream_idle_timeout";

export interface AgyErrorClassification {
  readonly kind: AgyErrorKind;
  readonly failoverEligible: boolean;
  readonly cooldownEligible: boolean;
  readonly summary: string;
}

export interface LoginStatusResult {
  readonly loggedIn: boolean;
  readonly exitCode: number | null;
  readonly kind?: AgyErrorKind;
  readonly email?: string | null;
  readonly authLabel?: string | null;
  readonly summary: string;
}

export interface UsageFetchSuccess {
  readonly ok: true;
  readonly snapshot: QuotaSnapshot;
}

export interface UsageFetchFailure {
  readonly ok: false;
  readonly kind: AgyErrorKind;
  readonly error: string;
}

export type UsageFetchResult = UsageFetchSuccess | UsageFetchFailure;

export interface RefreshResult {
  readonly accountId: string;
  readonly ok: boolean;
  readonly account: Account | null;
  readonly error: string | null;
}

export interface RefreshAllResult {
  readonly ok: boolean;
  readonly results: readonly RefreshResult[];
}
