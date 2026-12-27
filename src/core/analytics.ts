import { MODEL_CATALOG, resolveModelAndEffort } from "./openai-format.js";
import type { Account, RequestLog, ResolvedBucket } from "./types.js";

export type AnalyticsRange = "24h" | "7d" | "30d";
export interface ModelPricing { readonly inputPer1M: number; readonly outputPer1M: number; readonly cacheReadPer1M: number; }
export interface LogCostEstimate { readonly estimatedUsd: number; readonly cacheSavedUsd: number; }
export interface AnalyticsSummary {
  readonly totalRequests: number; readonly successRequests: number; readonly errorRequests: number; readonly successRatePct: number;
  readonly failoverRequests: number; readonly promptTokens: number; readonly completionTokens: number; readonly totalTokens: number;
  readonly cacheReadTokens: number; readonly stickyReuseCount: number; readonly cacheHitRatePct: number;
  readonly estimatedSavedUsd: number; readonly cacheSavedUsd: number;
  readonly avgLatencyMs: number | null; readonly p50LatencyMs: number | null; readonly p95LatencyMs: number | null;
}
export interface AnalyticsBucketPoint {
  readonly bucketStart: string; readonly label: string; readonly requests: number; readonly errors: number;
  readonly totalTokens: number; readonly cacheReadTokens: number; readonly estimatedSavedUsd: number;
}
export interface AnalyticsModelRow {
  readonly model: string; readonly bucket: ResolvedBucket; readonly requests: number; readonly errors: number;
  readonly totalTokens: number; readonly cacheReadTokens: number; readonly avgLatencyMs: number | null;
  readonly estimatedSavedUsd: number; readonly sharePct: number;
}
export interface AnalyticsAccountRow {
  readonly accountId: string | null; readonly alias: string; readonly requests: number; readonly errors: number;
  readonly successRatePct: number; readonly totalTokens: number; readonly cacheReadTokens: number;
  readonly stickyReuseCount: number; readonly cacheHitRatePct: number; readonly avgLatencyMs: number | null;
  readonly estimatedSavedUsd: number;
}
export interface AnalyticsReport {
  readonly range: AnalyticsRange; readonly generatedAt: string; readonly sinceAt: string; readonly pricingNote: string;
  readonly summary: AnalyticsSummary; readonly timeseries: readonly AnalyticsBucketPoint[];
  readonly byModel: readonly AnalyticsModelRow[]; readonly byAccount: readonly AnalyticsAccountRow[];
}

export const PRICING_NOTE = "Reference public API USD-per-1M-token estimate, not actual billing.";
export const MODEL_REFERENCE_PRICING: Readonly<Record<string, ModelPricing>> = Object.freeze({
  "gemini-4-neon": { inputPer1M: 2.0, outputPer1M: 12.0, cacheReadPer1M: 0.2 },
  "gemini-4-carbon": { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 },
  "gemini-4-hydrogen": { inputPer1M: 0.75, outputPer1M: 3.5, cacheReadPer1M: 0.08 },
  "gemini-helium": { inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.13 },
  "claude-opus-5-5": { inputPer1M: 15.0, outputPer1M: 75.0, cacheReadPer1M: 1.5 },
  "claude-sonnet-5-5": { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 },
});
export const BUCKET_FALLBACK_PRICING: Readonly<Record<ResolvedBucket, ModelPricing>> = Object.freeze({
  gemini: { inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.13 },
  "3p": { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 },
});

const LIFECYCLE_STATUSES: ReadonlySet<string> = new Set(["acp_started", "acp_ended", "acp_exit"]);
const CATALOG_BUCKETS: ReadonlyMap<string, ResolvedBucket> = new Map(MODEL_CATALOG.map((entry) => [entry.id, entry.bucket]));
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const FUTURE_SKEW_MS = 60_000;

interface MutableBucket {
  readonly bucketStart: string; readonly label: string;
  requests: number; errors: number; totalTokens: number; cacheReadTokens: number; estimatedSavedUsd: number;
}
interface MutableModel {
  readonly model: string; readonly bucket: ResolvedBucket;
  requests: number; errors: number; totalTokens: number; cacheReadTokens: number;
  latencySum: number; latencyCount: number; estimatedSavedUsd: number;
}
interface MutableAccount {
  readonly accountId: string | null; readonly alias: string;
  requests: number; errors: number; totalTokens: number; cacheReadTokens: number;
  stickyReuseCount: number; latencySum: number; latencyCount: number; estimatedSavedUsd: number;
}
interface Accumulator {
  readonly buckets: MutableBucket[]; readonly models: Map<string, MutableModel>;
  readonly accounts: Map<string, MutableAccount>; readonly accountIdByAlias: ReadonlyMap<string, string>;
  readonly latencies: number[]; readonly bucketCount: number; readonly stepMs: number; readonly startMs: number;
  totalRequests: number; successRequests: number; errorRequests: number; failoverRequests: number;
  promptTokens: number; completionTokens: number; totalTokens: number; cacheReadTokens: number;
  stickyReuseCount: number; estimatedSavedUsd: number; cacheSavedUsd: number; latencySum: number;
}

const safeNonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const roundUsd = (v: number): number => (Number.isFinite(v) && v > 0 ? Number(v.toFixed(6)) : 0);
const roundPct = (v: number): number => (Number.isFinite(v) && v > 0 ? Number(Math.min(100, v).toFixed(2)) : 0);
const pad2 = (v: number): string => String(v).padStart(2, "0");
const avgOrNull = (sum: number, count: number): number | null => (count > 0 ? Math.round(sum / count) : null);

function resolveBucket(modelName: string | null, rawBucket: string | null): ResolvedBucket {
  if (rawBucket === "3p" || rawBucket === "gemini") return rawBucket;
  if (modelName) {
    const base = resolveModelAndEffort(modelName, null).model;
    const known = CATALOG_BUCKETS.get(base);
    if (known) return known;
    if (base.toLowerCase().includes("claude")) return "3p";
  }
  return "gemini";
}

function resolvePricing(modelName: string | null, bucket: ResolvedBucket): ModelPricing {
  if (modelName) {
    if (MODEL_REFERENCE_PRICING[modelName]) return MODEL_REFERENCE_PRICING[modelName];
    const base = resolveModelAndEffort(modelName, null).model;
    if (MODEL_REFERENCE_PRICING[base]) return MODEL_REFERENCE_PRICING[base];
  }
  return BUCKET_FALLBACK_PRICING[bucket];
}

export function estimateLogCostUsd(
  log: Pick<RequestLog, "model" | "bucket" | "promptTokens" | "completionTokens" | "cacheReadTokens">,
): LogCostEstimate {
  const prompt = safeNonNeg(log.promptTokens);
  const completion = safeNonNeg(log.completionTokens);
  const cacheRead = Math.min(safeNonNeg(log.cacheReadTokens), prompt);
  const uncachedPrompt = Math.max(0, prompt - cacheRead);
  const pricing = resolvePricing(log.model, resolveBucket(log.model, log.bucket));
  const estimated = (uncachedPrompt * pricing.inputPer1M + cacheRead * pricing.cacheReadPer1M + completion * pricing.outputPer1M) / 1_000_000;
  const cacheSaved = (cacheRead * Math.max(0, pricing.inputPer1M - pricing.cacheReadPer1M)) / 1_000_000;
  return { estimatedUsd: roundUsd(estimated), cacheSavedUsd: roundUsd(cacheSaved) };
}

export function parseAnalyticsRange(raw: string | null | undefined): AnalyticsRange | null {
  if (raw === null || raw === undefined || raw === "") return "24h";
  return raw === "24h" || raw === "7d" || raw === "30d" ? raw : null;
}

export function rangeWindowConfig(
  range: AnalyticsRange,
  nowMs: number,
): { readonly bucketCount: number; readonly stepMs: number; readonly startMs: number } {
  const date = new Date(nowMs);
  if (range === "24h") {
    date.setUTCMinutes(0, 0, 0);
    return { bucketCount: 24, stepMs: HOUR_MS, startMs: date.getTime() - 23 * HOUR_MS };
  }
  date.setUTCHours(0, 0, 0, 0);
  const bucketCount = range === "7d" ? 7 : 30;
  return { bucketCount, stepMs: DAY_MS, startMs: date.getTime() - (bucketCount - 1) * DAY_MS };
}

function formatBucketLabel(bucketMs: number, range: AnalyticsRange): string {
  const date = new Date(bucketMs);
  return range === "24h" ? `${pad2(date.getUTCHours())}:00` : `${pad2(date.getUTCMonth() + 1)}/${pad2(date.getUTCDate())}`;
}

function computePercentile(sorted: readonly number[], pct: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function createAccumulator(range: AnalyticsRange, accounts: readonly Account[], nowMs: number): Accumulator {
  const { bucketCount, stepMs, startMs } = rangeWindowConfig(range, nowMs);
  const buckets: MutableBucket[] = Array.from({ length: bucketCount }, (_, i) => {
    const ms = startMs + i * stepMs;
    return { bucketStart: new Date(ms).toISOString(), label: formatBucketLabel(ms, range), requests: 0, errors: 0, totalTokens: 0, cacheReadTokens: 0, estimatedSavedUsd: 0 };
  });
  const accountMap = new Map<string, MutableAccount>();
  for (const a of accounts) {
    accountMap.set(`id:${a.id}`, { accountId: a.id, alias: a.alias, requests: 0, errors: 0, totalTokens: 0, cacheReadTokens: 0, stickyReuseCount: 0, latencySum: 0, latencyCount: 0, estimatedSavedUsd: 0 });
  }
  return {
    buckets, models: new Map(), accounts: accountMap,
    accountIdByAlias: new Map(accounts.map((a) => [a.alias, a.id])),
    latencies: [], bucketCount, stepMs, startMs,
    totalRequests: 0, successRequests: 0, errorRequests: 0, failoverRequests: 0,
    promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheReadTokens: 0,
    stickyReuseCount: 0, estimatedSavedUsd: 0, cacheSavedUsd: 0, latencySum: 0,
  };
}

function recordLog(acc: Accumulator, log: RequestLog, stamp: number): void {
  const cost = estimateLogCostUsd(log);
  const prompt = safeNonNeg(log.promptTokens);
  const completion = safeNonNeg(log.completionTokens);
  const total = safeNonNeg(log.totalTokens) || prompt + completion;
  const cacheRead = Math.min(safeNonNeg(log.cacheReadTokens), prompt);
  const isError = log.status === "error";
  const latency = typeof log.latencyMs === "number" && Number.isFinite(log.latencyMs) && log.latencyMs >= 0 ? log.latencyMs : null;

  acc.totalRequests += 1;
  if (log.status === "success") acc.successRequests += 1;
  else if (isError) acc.errorRequests += 1;
  if (safeNonNeg(log.failoverAttempts) > 0) acc.failoverRequests += 1;
  acc.promptTokens += prompt;
  acc.completionTokens += completion;
  acc.totalTokens += total;
  acc.cacheReadTokens += cacheRead;
  if (log.cacheReused === true) acc.stickyReuseCount += 1;
  acc.estimatedSavedUsd += cost.estimatedUsd;
  acc.cacheSavedUsd += cost.cacheSavedUsd;
  if (latency !== null) { acc.latencies.push(latency); acc.latencySum += latency; }

  const point = acc.buckets[Math.min(acc.bucketCount - 1, Math.max(0, Math.floor((stamp - acc.startMs) / acc.stepMs)))];
  point.requests += 1;
  if (isError) point.errors += 1;
  point.totalTokens += total;
  point.cacheReadTokens += cacheRead;
  point.estimatedSavedUsd = roundUsd(point.estimatedSavedUsd + cost.estimatedUsd);

  const modelName = log.model && log.model.trim().length > 0 ? log.model.trim() : "unknown";
  const m = acc.models.get(modelName) ?? { model: modelName, bucket: resolveBucket(modelName, log.bucket), requests: 0, errors: 0, totalTokens: 0, cacheReadTokens: 0, latencySum: 0, latencyCount: 0, estimatedSavedUsd: 0 };
  m.requests += 1; if (isError) m.errors += 1; m.totalTokens += total; m.cacheReadTokens += cacheRead; m.estimatedSavedUsd += cost.estimatedUsd;
  if (latency !== null) { m.latencySum += latency; m.latencyCount += 1; }
  acc.models.set(modelName, m);

  const alias = log.accountAlias && log.accountAlias.trim().length > 0 ? log.accountAlias.trim() : "(unassigned)";
  const accountId = log.accountId ?? acc.accountIdByAlias.get(alias) ?? null;
  const key = accountId !== null ? `id:${accountId}` : `alias:${alias}`;
  const a = acc.accounts.get(key) ?? { accountId, alias, requests: 0, errors: 0, totalTokens: 0, cacheReadTokens: 0, stickyReuseCount: 0, latencySum: 0, latencyCount: 0, estimatedSavedUsd: 0 };
  a.requests += 1; if (isError) a.errors += 1; a.totalTokens += total; a.cacheReadTokens += cacheRead;
  if (log.cacheReused === true) a.stickyReuseCount += 1;
  a.estimatedSavedUsd += cost.estimatedUsd;
  if (latency !== null) { a.latencySum += latency; a.latencyCount += 1; }
  acc.accounts.set(key, a);
}

function finalizeModels(map: Map<string, MutableModel>, totalTokens: number, totalRequests: number): AnalyticsModelRow[] {
  return [...map.values()]
    .map((m) => ({
      model: m.model, bucket: m.bucket, requests: m.requests, errors: m.errors,
      totalTokens: m.totalTokens, cacheReadTokens: m.cacheReadTokens,
      avgLatencyMs: avgOrNull(m.latencySum, m.latencyCount), estimatedSavedUsd: roundUsd(m.estimatedSavedUsd),
      sharePct: roundPct(totalTokens > 0 ? (m.totalTokens / totalTokens) * 100 : totalRequests > 0 ? (m.requests / totalRequests) * 100 : 0),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.model.localeCompare(b.model));
}

function finalizeAccounts(map: Map<string, MutableAccount>): AnalyticsAccountRow[] {
  return [...map.values()]
    .map((a) => ({
      accountId: a.accountId, alias: a.alias, requests: a.requests, errors: a.errors,
      successRatePct: a.requests > 0 ? roundPct(((a.requests - a.errors) / a.requests) * 100) : 0,
      totalTokens: a.totalTokens, cacheReadTokens: a.cacheReadTokens, stickyReuseCount: a.stickyReuseCount,
      cacheHitRatePct: a.requests > 0 ? roundPct((a.stickyReuseCount / a.requests) * 100) : 0,
      avgLatencyMs: avgOrNull(a.latencySum, a.latencyCount), estimatedSavedUsd: roundUsd(a.estimatedSavedUsd),
    }))
    .sort((a, b) => b.requests - a.requests || b.totalTokens - a.totalTokens || a.alias.localeCompare(b.alias));
}

export function computeAnalyticsReport(
  logs: readonly RequestLog[],
  accounts: readonly Account[],
  range: AnalyticsRange,
  nowMs: number = Date.now(),
): AnalyticsReport {
  const acc = createAccumulator(range, accounts, nowMs);
  for (const log of logs) {
    if (LIFECYCLE_STATUSES.has(log.status)) continue;
    const stamp = Date.parse(log.timestamp);
    if (!Number.isFinite(stamp) || stamp < acc.startMs || stamp > nowMs + FUTURE_SKEW_MS) continue;
    recordLog(acc, log, stamp);
  }
  acc.latencies.sort((a, b) => a - b);
  return {
    range,
    generatedAt: new Date(nowMs).toISOString(),
    sinceAt: new Date(acc.startMs).toISOString(),
    pricingNote: PRICING_NOTE,
    summary: {
      totalRequests: acc.totalRequests, successRequests: acc.successRequests, errorRequests: acc.errorRequests,
      successRatePct: acc.totalRequests > 0 ? roundPct((acc.successRequests / acc.totalRequests) * 100) : 0,
      failoverRequests: acc.failoverRequests, promptTokens: acc.promptTokens, completionTokens: acc.completionTokens,
      totalTokens: acc.totalTokens, cacheReadTokens: acc.cacheReadTokens, stickyReuseCount: acc.stickyReuseCount,
      cacheHitRatePct: acc.totalRequests > 0 ? roundPct((acc.stickyReuseCount / acc.totalRequests) * 100) : 0,
      estimatedSavedUsd: roundUsd(acc.estimatedSavedUsd), cacheSavedUsd: roundUsd(acc.cacheSavedUsd),
      avgLatencyMs: avgOrNull(acc.latencySum, acc.latencies.length),
      p50LatencyMs: computePercentile(acc.latencies, 50), p95LatencyMs: computePercentile(acc.latencies, 95),
    },
    timeseries: acc.buckets,
    byModel: finalizeModels(acc.models, acc.totalTokens, acc.totalRequests),
    byAccount: finalizeAccounts(acc.accounts),
  };
}
