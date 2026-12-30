import { validateSettingsPatch, type ValidationResult } from "../core/settings.js";
import {
  DEFAULT_SETTINGS,
  type Account,
  type AccountMode,
  type AccountStatus,
  type AttemptError,
  type QuotaSnapshot,
  type QuotaWindow,
  type RequestLog,
  type RequestLogStatus,
  type Settings,
} from "../core/types.js";

export type SqlRow = Record<string, unknown>;

const ACCOUNT_MODES: ReadonlySet<string> = new Set(["host", "isolated"]);
const ACCOUNT_STATUSES: ReadonlySet<string> = new Set(["ok", "paused", "disabled", "needs_login", "tos_error", "error"]);
const LOG_STATUSES: ReadonlySet<string> = new Set([
  "success",
  "error",
  "cancelled",
  "rate_limited",
  "acp_started",
  "acp_ended",
  "acp_exit",
]);

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function requiredText(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseQuotaWindow(raw: unknown): QuotaWindow | null {
  if (!isRecord(raw)) {
    return null;
  }
  const resetAt = raw.resetAt;
  if (typeof raw.remainingPct !== "number" || !Number.isFinite(raw.remainingPct)) {
    return null;
  }
  if (resetAt !== null && typeof resetAt !== "string") {
    return null;
  }
  if (typeof raw.disabled !== "boolean") {
    return null;
  }
  return { remainingPct: raw.remainingPct, resetAt, disabled: raw.disabled };
}

function parseQuotaSnapshot(raw: unknown): QuotaSnapshot | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  const parsed = tryParse(raw);
  if (!isRecord(parsed) || typeof parsed.fetchedAt !== "string") {
    return null;
  }
  const gemini5h = parseQuotaWindow(parsed.gemini5h);
  const geminiWeekly = parseQuotaWindow(parsed.geminiWeekly);
  const thirdParty5h = parseQuotaWindow(parsed.thirdParty5h);
  const thirdPartyWeekly = parseQuotaWindow(parsed.thirdPartyWeekly);
  if (gemini5h === null || geminiWeekly === null || thirdParty5h === null || thirdPartyWeekly === null) {
    return null;
  }
  return { gemini5h, geminiWeekly, thirdParty5h, thirdPartyWeekly, fetchedAt: parsed.fetchedAt };
}

function tryParse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function parseAttemptErrors(raw: unknown): readonly AttemptError[] {
  if (typeof raw !== "string" || raw.length === 0) {
    return [];
  }
  const parsed = tryParse(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter(isAttemptError);
}

function isAttemptError(value: unknown): value is AttemptError {
  return (
    isRecord(value) &&
    typeof value.accountId === "string" &&
    typeof value.accountAlias === "string" &&
    typeof value.kind === "string" &&
    typeof value.message === "string"
  );
}

export function rowToAccount(row: SqlRow): Account {
  const rawMode = requiredText(row.mode, "isolated");
  const mode: AccountMode = ACCOUNT_MODES.has(rawMode) ? (rawMode as AccountMode) : "isolated";
  const rawStatus = requiredText(row.status, "error");
  const status: AccountStatus = ACCOUNT_STATUSES.has(rawStatus) ? (rawStatus as AccountStatus) : "error";
  return {
    id: requiredText(row.id, ""),
    alias: requiredText(row.alias, ""),
    email: textOrNull(row.email),
    planLabel: textOrNull(row.plan_label),
    mode,
    homePath: requiredText(row.home_path, ""),
    proxyUrl: textOrNull(row.proxy_url),
    priority: numberOrZero(row.priority),
    status,
    statusReason: textOrNull(row.status_reason),
    cooldownUntil: textOrNull(row.cooldown_until),
    cooldownStartedAt: textOrNull(row.cooldown_started_at),
    quota: parseQuotaSnapshot(row.quota_json),
    createdAt: requiredText(row.created_at, ""),
    updatedAt: requiredText(row.updated_at, ""),
    lastUsedAt: textOrNull(row.last_used_at),
    lastRefreshAt: textOrNull(row.last_refresh_at),
    lastError: textOrNull(row.last_error),
    requestCount: numberOrZero(row.request_count),
  };
}

export function rowToRequestLog(row: SqlRow): RequestLog {
  const rawStatus = requiredText(row.status, "error");
  const status: RequestLogStatus = LOG_STATUSES.has(rawStatus) ? (rawStatus as RequestLogStatus) : "error";
  return {
    id: numberOrZero(row.id),
    requestId: requiredText(row.request_id, ""),
    timestamp: requiredText(row.timestamp, ""),
    interface: requiredText(row.interface, "openai"),
    model: textOrNull(row.model),
    bucket: textOrNull(row.bucket),
    accountId: textOrNull(row.account_id),
    accountAlias: textOrNull(row.account_alias),
    status,
    httpStatus: numberOrNull(row.http_status),
    latencyMs: numberOrNull(row.latency_ms),
    promptTokens: numberOrZero(row.prompt_tokens),
    completionTokens: numberOrZero(row.completion_tokens),
    totalTokens: numberOrZero(row.total_tokens),
    cacheReadTokens: numberOrZero(row.cache_read_tokens),
    cacheReused: row.cache_reused === 1 || row.cache_reused === true,
    failoverAttempts: numberOrZero(row.failover_attempts),
    attemptErrors: parseAttemptErrors(row.attempt_errors),
    error: textOrNull(row.error),
  };
}

/** Merge persisted key/value settings over defaults, ignoring corrupt values. */
export function settingsFromRows(rows: readonly SqlRow[]): Settings {
  return rows.reduce<Settings>((current, row) => {
    const key = textOrNull(row.key);
    const value = textOrNull(row.value);
    if (key === null || value === null) {
      return current;
    }
    const parsed = tryParse(value);
    const validated: ValidationResult<Settings> = validateSettingsPatch(current, { [key]: parsed });
    return validated.ok ? validated.value : current;
  }, DEFAULT_SETTINGS);
}
