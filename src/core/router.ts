import { resolveRoutingBucket } from "./quota.js";
import type {
  Account,
  QuotaSnapshot,
  QuotaWindow,
  ResolvedBucket,
  RouterInput,
  SelectionFailure,
  SelectionResult,
} from "./types.js";

const FULL_PERCENT = 100;
const STICKY_MIN_RESERVE_PCT = 5;
const MAX_COOLDOWN_MS = 60 * 60 * 1000;
const MAX_BACKOFF_EXPONENT = 2;
const AUTO_DRAIN_5H_MS = 3_600_000;
const AUTO_DRAIN_WEEKLY_MS = 43_200_000;
const AUTO_RESET_BONUS_WINDOW_MS = 18_000_000;
const AUTO_RESET_BONUS_MAX = 15;
const FAILURE_MESSAGES = {
  no_accounts: "No accounts are configured.",
  no_eligible_accounts: "No account is currently eligible (paused, disabled, login required, or TOS error).",
  all_cooling_down: "All eligible accounts are cooling down after rate-limit errors.",
  all_at_capacity: "All eligible accounts are at their concurrency limit.",
  all_exhausted: "All eligible accounts have exhausted their quota for this bucket.",
} as const;

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(FULL_PERCENT, Math.max(0, value));
}

/** Progressive rate-limit cooldown: base, 2x, then 4x, capped at 60 minutes. */
export function computeCooldownMs(consecutiveErrors: number, baseMin: number): number {
  const streak = Number.isFinite(consecutiveErrors) ? Math.max(1, Math.floor(consecutiveErrors)) : 1;
  const baseMs = Math.max(0, Number.isFinite(baseMin) ? baseMin : 0) * 60_000;
  const multiplier = 2 ** Math.min(streak - 1, MAX_BACKOFF_EXPONENT);
  const capMs = Math.max(MAX_COOLDOWN_MS, baseMs);
  return Math.min(capMs, baseMs * multiplier);
}

interface BucketWindows {
  readonly fiveHour: QuotaWindow;
  readonly weekly: QuotaWindow;
}

function selectBucketWindows(quota: QuotaSnapshot, bucket: ResolvedBucket): BucketWindows {
  switch (bucket) {
    case "gemini": {
      return { fiveHour: quota.gemini5h, weekly: quota.geminiWeekly };
    }
    case "3p": {
      return { fiveHour: quota.thirdParty5h, weekly: quota.thirdPartyWeekly };
    }
  }
}

/**
 * Effective bucket remaining percentage.
 * A bucket whose windows are both disabled is unsupported and contributes 0%, never 100%.
 * A disabled 5-hour window contributes 0% when its paired weekly window is already 0%.
 * Missing snapshots return null (unknown quota), never zero.
 */
export function computeEffectiveRemainingPct(quota: QuotaSnapshot | null, bucket: ResolvedBucket): number | null {
  if (quota === null) {
    return null;
  }
  const { fiveHour, weekly } = selectBucketWindows(quota, bucket);
  if (fiveHour.disabled && weekly.disabled) {
    return 0;
  }
  const fiveHourPct = fiveHour.disabled
    ? weekly.remainingPct <= 0
      ? 0
      : FULL_PERCENT
    : clampPercent(fiveHour.remainingPct);
  const weeklyPct = weekly.disabled
    ? fiveHour.remainingPct <= 0
      ? 0
      : FULL_PERCENT
    : clampPercent(weekly.remainingPct);
  return Math.min(fiveHourPct, weeklyPct);
}

export function cooldownRemainingMs(account: Account, nowMs: number): number {
  if (account.cooldownUntil === null) {
    return 0;
  }
  const untilMs = Date.parse(account.cooldownUntil);
  if (Number.isNaN(untilMs) || untilMs <= nowMs) {
    return 0;
  }
  return untilMs - nowMs;
}

/** True when a bucket window reset happened after the cooldown began, so the stale cooldown expires. */
function bucketResetSinceCooldown(account: Account, bucket: ResolvedBucket, nowMs: number): boolean {
  if (account.quota === null) {
    return false;
  }
  const beganMs = Date.parse(account.cooldownStartedAt ?? account.updatedAt);
  if (!Number.isFinite(beganMs)) {
    return false;
  }
  const { fiveHour, weekly } = selectBucketWindows(account.quota, bucket);
  return [fiveHour.resetAt, weekly.resetAt].some((value) => {
    const resetMs = value === null ? Number.NaN : Date.parse(value);
    return Number.isFinite(resetMs) && resetMs > beganMs && resetMs <= nowMs;
  });
}

export function cooldownRemainingForBucketMs(account: Account, bucket: ResolvedBucket, nowMs: number): number {
  const remaining = cooldownRemainingMs(account, nowMs);
  if (remaining <= 0 || bucketResetSinceCooldown(account, bucket, nowMs)) {
    return 0;
  }
  return remaining;
}

export function isCoolingDown(account: Account, nowMs: number): boolean {
  return cooldownRemainingMs(account, nowMs) > 0;
}

/** Priority ascending, then creation time ascending, then id for determinism. */
export function compareAccountOrder(left: Account, right: Account): number {
  if (left.priority !== right.priority) {
    return left.priority - right.priority;
  }
  return compareCreationOrder(left, right);
}

function compareCreationOrder(left: Account, right: Account): number {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function failure(
  reason: SelectionFailure["reason"],
  retryAfterMs: number | null,
  detail?: string,
): SelectionFailure {
  return { ok: false, reason, retryAfterMs, detail: detail ?? FAILURE_MESSAGES[reason] };
}

function success(
  account: Account,
  bucket: ResolvedBucket,
  reason: string,
  effectiveRemainingPct: number | null,
): SelectionResult {
  return { ok: true, account, reason, bucket, effectiveRemainingPct, unknownQuota: effectiveRemainingPct === null };
}

interface EligibilityOutcome {
  readonly candidates: readonly Account[];
  readonly softCapacityFallback: boolean;
  readonly failure: SelectionFailure | null;
}

function evaluateEligibility(input: RouterInput, bucket: ResolvedBucket): EligibilityOutcome {
  const pool = input.accounts.filter((account) => !input.excludeAccountIds.has(account.id));
  if (pool.length === 0) {
    return { candidates: [], softCapacityFallback: false, failure: failure("no_accounts", null) };
  }
  const active = pool.filter((account) => account.status === "ok");
  if (active.length === 0) {
    return { candidates: [], softCapacityFallback: false, failure: failure("no_eligible_accounts", null) };
  }
  const cooling = active.filter((account) => cooldownRemainingForBucketMs(account, bucket, input.nowMs) > 0);
  const ready = active.filter((account) => cooldownRemainingForBucketMs(account, bucket, input.nowMs) === 0);
  if (ready.length === 0) {
    const retryAfterMs = Math.min(...cooling.map((account) => cooldownRemainingForBucketMs(account, bucket, input.nowMs)));
    return { candidates: [], softCapacityFallback: false, failure: failure("all_cooling_down", retryAfterMs) };
  }
  const maxConcurrent = Math.max(1, Math.floor(input.maxConcurrentPerAccount));
  // Soft admission checks headroom only among accounts that can serve this bucket.
  const candidates = input.softConcurrency ? ready.filter(account => effectiveFor(account, bucket) !== 0) : ready;
  if (candidates.length === 0) {
    const retryAfterMs = earliestRetryAfterMs(active, input, bucket);
    return { candidates, softCapacityFallback: false, failure: failure("all_exhausted", retryAfterMs) };
  }
  const belowCap = candidates.filter(account => (input.activeConcurrency.get(account.id) ?? 0) < maxConcurrent);
  if (belowCap.length > 0) {
    return { candidates: belowCap, softCapacityFallback: false, failure: null };
  }
  if (!input.softConcurrency) {
    return { candidates: [], softCapacityFallback: false, failure: failure("all_at_capacity", null) };
  }
  return { candidates, softCapacityFallback: true, failure: null };
}

function windowResetRemainingMs(window: QuotaWindow, nowMs: number): number | null {
  if (window.resetAt === null) {
    return null;
  }
  const resetMs = Date.parse(window.resetAt);
  return Number.isFinite(resetMs) && resetMs > nowMs ? resetMs - nowMs : null;
}

function bucketResetRemainingMs(account: Account, bucket: ResolvedBucket, nowMs: number): number | null {
  if (account.quota === null) {
    return null;
  }
  const { fiveHour, weekly } = selectBucketWindows(account.quota, bucket);
  const resetTimes = [windowResetRemainingMs(fiveHour, nowMs), windowResetRemainingMs(weekly, nowMs)].filter(
    (value): value is number => value !== null,
  );
  return resetTimes.length === 0 ? null : Math.min(...resetTimes);
}

function primaryResetRemainingMs(account: Account, bucket: ResolvedBucket, nowMs: number): number | null {
  if (account.quota === null) {
    return null;
  }
  const { fiveHour, weekly } = selectBucketWindows(account.quota, bucket);
  return windowResetRemainingMs(weekly, nowMs) ?? windowResetRemainingMs(fiveHour, nowMs);
}

function earliestRetryAfterMs(pool: readonly Account[], input: RouterInput, bucket: ResolvedBucket): number | null {
  const candidates = pool
    .flatMap((account) => [
      cooldownRemainingForBucketMs(account, bucket, input.nowMs) || null,
      bucketResetRemainingMs(account, bucket, input.nowMs),
    ])
    .filter((value): value is number => value !== null && value > 0);
  return candidates.length === 0 ? null : Math.min(...candidates);
}

function effectiveFor(account: Account, bucket: ResolvedBucket): number | null {
  return computeEffectiveRemainingPct(account.quota, bucket);
}

function pickBelowReserve(
  ordered: readonly Account[],
  bucket: ResolvedBucket,
  belowReason: string,
  unknownReason: string,
): SelectionResult {
  const knownPositive = ordered
    .map((account) => ({ account, remaining: effectiveFor(account, bucket) }))
    .filter((entry): entry is { account: Account; remaining: number } => entry.remaining !== null && entry.remaining > 0);
  if (knownPositive.length > 0) {
    const best = knownPositive.reduce((winner, entry) => (entry.remaining > winner.remaining ? entry : winner));
    return success(best.account, bucket, belowReason, best.remaining);
  }
  const unknown = ordered.find((account) => effectiveFor(account, bucket) === null);
  if (unknown !== undefined) {
    return success(unknown, bucket, unknownReason, null);
  }
  return failure("all_exhausted", null);
}

/** Sticky thread affinity: keep the cached account while it stays healthy above the small threshold. */
function pickPreferred(
  candidates: readonly Account[],
  bucket: ResolvedBucket,
  reservePct: number,
  preferredAccountId: string | null | undefined,
): SelectionResult | null {
  if (preferredAccountId === null || preferredAccountId === undefined) {
    return null;
  }
  const preferred = candidates.find((account) => account.id === preferredAccountId);
  if (preferred === undefined) {
    return null;
  }
  const remaining = effectiveFor(preferred, bucket);
  if (remaining === null) {
    return success(preferred, bucket, "sticky_preferred", null);
  }
  if (remaining <= 0) {
    return null;
  }
  const threshold = Math.min(clampPercent(reservePct), STICKY_MIN_RESERVE_PCT);
  if (remaining >= threshold) {
    return success(preferred, bucket, "sticky_preferred", remaining);
  }
  const otherViable = candidates.some((account) => {
    if (account.id === preferred.id) {
      return false;
    }
    const other = effectiveFor(account, bucket);
    return other === null || other > 0;
  });
  return otherViable ? null : success(preferred, bucket, "sticky_preferred", remaining);
}

function pickFillFirst(
  candidates: readonly Account[],
  bucket: ResolvedBucket,
  reservePct: number,
  preferEarlierReset: boolean,
  nowMs: number,
): SelectionResult {
  const ordered = [...candidates].sort((left, right) => {
    if (left.priority !== right.priority) {
      return left.priority - right.priority;
    }
    if (preferEarlierReset) {
      const leftReset = bucketResetRemainingMs(left, bucket, nowMs) ?? Number.POSITIVE_INFINITY;
      const rightReset = bucketResetRemainingMs(right, bucket, nowMs) ?? Number.POSITIVE_INFINITY;
      if (leftReset !== rightReset) {
        return leftReset - rightReset;
      }
    }
    return compareCreationOrder(left, right);
  });
  const reserveFloor = clampPercent(reservePct);
  const withReserve = ordered.find((account) => {
    const remaining = effectiveFor(account, bucket);
    return remaining !== null && remaining > 0 && remaining >= reserveFloor;
  });
  if (withReserve !== undefined) {
    return success(withReserve, bucket, "fill_first_reserve", effectiveFor(withReserve, bucket));
  }
  return pickBelowReserve(ordered, bucket, "fill_first_below_reserve", "fill_first_unknown_quota");
}

function pickResetDrain(
  candidates: readonly Account[],
  bucket: ResolvedBucket,
  reservePct: number,
  nowMs: number,
): SelectionResult {
  const ordered = [...candidates].sort(compareAccountOrder);
  const reserveFloor = clampPercent(reservePct);
  const aboveReserve = ordered
    .filter((account) => {
      const remaining = effectiveFor(account, bucket);
      return remaining !== null && remaining > 0 && remaining >= reserveFloor;
    })
    .sort((left, right) => {
      const leftReset = primaryResetRemainingMs(left, bucket, nowMs) ?? Number.POSITIVE_INFINITY;
      const rightReset = primaryResetRemainingMs(right, bucket, nowMs) ?? Number.POSITIVE_INFINITY;
      if (leftReset !== rightReset) {
        return leftReset - rightReset;
      }
      return compareAccountOrder(left, right);
    });
  if (aboveReserve.length > 0) {
    const winner = aboveReserve[0];
    return success(winner, bucket, "reset_drain", effectiveFor(winner, bucket));
  }
  return pickBelowReserve(ordered, bucket, "reset_drain_below_reserve", "reset_drain_unknown_quota");
}

function soonExpiringResetMs(account: Account, bucket: ResolvedBucket, nowMs: number): number | null {
  if (account.quota === null) return null;
  const { fiveHour, weekly } = selectBucketWindows(account.quota, bucket);
  const h5 = fiveHour.disabled ? null : windowResetRemainingMs(fiveHour, nowMs);
  const wk = weekly.disabled ? null : windowResetRemainingMs(weekly, nowMs);
  const soon = [h5 !== null && h5 <= AUTO_DRAIN_5H_MS ? h5 : null, wk !== null && wk <= AUTO_DRAIN_WEEKLY_MS ? wk : null]
    .filter((value): value is number => value !== null);
  return soon.length === 0 ? null : Math.min(...soon);
}

function activeBucketResetRemainingMs(account: Account, bucket: ResolvedBucket, nowMs: number): number | null {
  if (account.quota === null) return null;
  const { fiveHour, weekly } = selectBucketWindows(account.quota, bucket);
  const times = [
    fiveHour.disabled ? null : windowResetRemainingMs(fiveHour, nowMs),
    weekly.disabled ? null : windowResetRemainingMs(weekly, nowMs),
  ].filter((value): value is number => value !== null);
  return times.length === 0 ? null : Math.min(...times);
}

function computeAutoScore(remaining: number, activeLoad: number, maxConcurrent: number, earliestResetMs: number | null): number {
  const freeSlotRatio = Math.min(1, Math.max(Number.EPSILON, (maxConcurrent - activeLoad) / maxConcurrent));
  const resetBonus = earliestResetMs !== null && earliestResetMs <= AUTO_RESET_BONUS_WINDOW_MS
    ? Math.min(AUTO_RESET_BONUS_MAX, Math.max(0, AUTO_RESET_BONUS_MAX * (1 - earliestResetMs / AUTO_RESET_BONUS_WINDOW_MS)))
    : 0;
  return remaining * (0.65 + 0.35 * freeSlotRatio) + resetBonus;
}

interface AutoCandidateMetric {
  readonly account: Account;
  readonly remaining: number | null;
  readonly activeLoad: number;
  readonly openSessions: number;
  readonly soonResetMs: number | null;
  readonly earliestResetMs: number | null;
}

function pickAutoBelowReserve(withMetrics: readonly AutoCandidateMetric[], bucket: ResolvedBucket): SelectionResult {
  const knownPositive = withMetrics
    .filter((entry): entry is AutoCandidateMetric & { remaining: number } => entry.remaining !== null && entry.remaining > 0)
    .sort((left, right) =>
      left.activeLoad - right.activeLoad ||
      right.remaining - left.remaining ||
      left.openSessions - right.openSessions ||
      (left.earliestResetMs ?? Number.POSITIVE_INFINITY) - (right.earliestResetMs ?? Number.POSITIVE_INFINITY) ||
      compareAccountOrder(left.account, right.account),
    );
  if (knownPositive.length > 0) {
    return success(knownPositive[0].account, bucket, "auto_below_reserve", knownPositive[0].remaining);
  }
  const unknown = withMetrics
    .filter((entry) => entry.remaining === null)
    .sort((left, right) => left.activeLoad - right.activeLoad ||
      left.openSessions - right.openSessions || compareAccountOrder(left.account, right.account));
  if (unknown.length > 0) {
    return success(unknown[0].account, bucket, "auto_unknown_quota", null);
  }
  return failure("all_exhausted", null);
}

function pickAuto(candidates: readonly Account[], bucket: ResolvedBucket, input: RouterInput): SelectionResult {
  const { reservePct, maxConcurrentPerAccount, activeConcurrency, nowMs } = input;
  const reserveFloor = clampPercent(reservePct);
  const maxConcurrent = Math.max(1, Math.floor(maxConcurrentPerAccount));
  const withMetrics: AutoCandidateMetric[] = candidates.map((account) => ({
    account,
    remaining: effectiveFor(account, bucket),
    activeLoad: Math.max(0, activeConcurrency.get(account.id) ?? 0),
    openSessions: input.openSessions?.get(account.id) ?? 0,
    soonResetMs: soonExpiringResetMs(account, bucket, nowMs),
    earliestResetMs: activeBucketResetRemainingMs(account, bucket, nowMs),
  }));
  const aboveReserve = withMetrics.filter(
    (entry): entry is AutoCandidateMetric & { remaining: number } => entry.remaining !== null && entry.remaining > 0 && entry.remaining >= reserveFloor,
  );
  const expiring = aboveReserve
    .filter((entry): entry is AutoCandidateMetric & { remaining: number; soonResetMs: number } => entry.soonResetMs !== null)
    .sort((left, right) =>
      left.soonResetMs - right.soonResetMs || left.activeLoad - right.activeLoad || right.remaining - left.remaining ||
      left.openSessions - right.openSessions || compareAccountOrder(left.account, right.account),
    );
  if (expiring.length > 0) {
    return success(expiring[0].account, bucket, "auto_reset_drain", expiring[0].remaining);
  }
  if (aboveReserve.length > 0) {
    const scored = aboveReserve
      .map((entry) => ({ ...entry, score: computeAutoScore(entry.remaining, entry.activeLoad, maxConcurrent, entry.earliestResetMs) }))
      .sort((left, right) =>
        right.score - left.score ||
        left.activeLoad - right.activeLoad ||
        left.openSessions - right.openSessions ||
        (left.earliestResetMs ?? Number.POSITIVE_INFINITY) - (right.earliestResetMs ?? Number.POSITIVE_INFINITY) ||
        compareAccountOrder(left.account, right.account),
      );
    return success(scored[0].account, bucket, "auto_balanced", scored[0].remaining);
  }
  return pickAutoBelowReserve(withMetrics, bucket);
}

function pickByPolicy(input: RouterInput, eligibility: EligibilityOutcome, bucket: ResolvedBucket): SelectionResult {
  const { candidates, softCapacityFallback } = eligibility;
  if (softCapacityFallback) {
    const [best] = candidates.map(account => ({
      account, remaining: effectiveFor(account, bucket),
      activeLoad: input.activeConcurrency.get(account.id) ?? 0,
      openSessions: input.openSessions?.get(account.id) ?? 0,
    })).sort((left, right) =>
      left.activeLoad - right.activeLoad || left.openSessions - right.openSessions ||
      (right.remaining ?? 0) - (left.remaining ?? 0) || compareAccountOrder(left.account, right.account));
    const reason = input.policy === "auto" ? "auto_soft_capacity" : "soft_capacity";
    return success(best.account, bucket, reason, best.remaining);
  }
  const preferred = pickPreferred(candidates, bucket, input.reservePct, input.preferredAccountId);
  if (preferred !== null) return preferred;
  switch (input.policy) {
    case "auto": return pickAuto(candidates, bucket, input);
    case "highest_remaining": return pickBelowReserve([...candidates].sort(compareAccountOrder), bucket, "highest_remaining", "unknown_quota_fallback");
    case "reset_drain": return pickResetDrain(candidates, bucket, input.reservePct, input.nowMs);
    case "fill_first": return pickFillFirst(candidates, bucket, input.reservePct, input.preferEarlierReset !== false, input.nowMs);
  }
}

/**
 * Pure zero-I/O account selector (FCIS core).
 * Unknown quota snapshots are usable. Soft admission ranks load before available quota.
 */
export function selectAccount(input: RouterInput): SelectionResult {
  const bucket = resolveRoutingBucket(input.bucket, null);
  const eligibility = evaluateEligibility(input, bucket);
  if (eligibility.failure !== null) {
    return eligibility.failure;
  }
  const picked = pickByPolicy(input, eligibility, bucket);
  if (picked.ok || picked.reason !== "all_exhausted") {
    return picked;
  }
  const pool = input.accounts.filter(
    (account) => !input.excludeAccountIds.has(account.id) && account.status === "ok",
  );
  return failure("all_exhausted", earliestRetryAfterMs(pool, input, bucket));
}
