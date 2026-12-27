import { MODEL_CATALOG, resolveModelAndEffort } from "./openai-format.js";
import { redactSecrets, truncateCodePoints } from "./redact.js";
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

export const MODEL_REFERENCE_PRICING: ReadonlyMap<string, ModelPricing> = new Map([
  ["gemini-4-neon", { inputPer1M: 2.0, outputPer1M: 12.0, cacheReadPer1M: 0.2 }],
  ["gemini-4-carbon", { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 }],
  ["gemini-4-hydrogen", { inputPer1M: 0.75, outputPer1M: 3.5, cacheReadPer1M: 0.08 }],
  ["gemini-helium", { inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.13 }],
  ["claude-opus-5-5", { inputPer1M: 15.0, outputPer1M: 75.0, cacheReadPer1M: 1.5 }],
  ["claude-sonnet-5-5", { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 }],
]);

const DEFAULT_GEMINI_PRICE: ModelPricing = { inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.13 };
export const BUCKET_FALLBACK_PRICING: ReadonlyMap<ResolvedBucket, ModelPricing> = new Map([
  ["gemini", DEFAULT_GEMINI_PRICE],
  ["3p", { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 }],
]);

const LIFECYCLE_STATUSES: ReadonlySet<string> = new Set(["acp_started", "acp_ended", "acp_exit"]);
const CATALOG_BUCKETS: ReadonlyMap<string, ResolvedBucket> = new Map(MODEL_CATALOG.map((entry) => [entry.id, entry.bucket]));
const EMAIL_PATTERN = /[^\s@"'<>()]+@[^\s@"'<>()]+\.[^\s@"'<>()]{2,}/gu;
const SHORT_BEARER_PATTERN = /\bBearer\s+\S+/gi;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_LATENCY_MS = DAY_MS;
const MAX_USD_CAP = 1_000_000_000_000;
const MAX_LABEL_LEN = 80;
const MAX_MODEL_LABEL_LEN = 120;

interface MutableBucket {
  readonly bucketStart: string; readonly label: string;
  requests: number; errors: number; totalTokens: number; cacheReadTokens: number; estimatedSavedUsd: number;
}
interface MutableModel {
  readonly model: string; readonly bucket: ResolvedBucket;
  requests: number; errors: number; totalTokens: number; exactTokens: bigint; cacheReadTokens: number;
  latencySum: number; latencyCount: number; estimatedSavedUsd: number;
}
interface MutableAccount {
  readonly accountId: string | null; readonly alias: string;
  requests: number; success: number; errors: number; totalTokens: number; cacheReadTokens: number;
  stickyReuseCount: number; latencySum: number; latencyCount: number; estimatedSavedUsd: number;
}
interface Accumulator {
  readonly buckets: MutableBucket[]; readonly models: Map<string, MutableModel>;
  readonly accounts: Map<string, MutableAccount>; readonly configuredIds: ReadonlySet<string>;
  readonly latencies: number[]; readonly bucketCount: number; readonly stepMs: number; readonly startMs: number;
  totalRequests: number; successRequests: number; errorRequests: number; failoverRequests: number;
  promptTokens: number; completionTokens: number; totalTokens: number; cacheReadTokens: number;
  stickyReuseCount: number; estimatedSavedUsd: number; cacheSavedUsd: number; latencySum: number;
}

const clampTokenCount = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return 0;
  return v >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : Math.floor(v);
};
const clampLatencyMs = (v: unknown): number | null => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  return Math.min(MAX_LATENCY_MS, v);
};
const safeAdd = (a: number, b: number, cap: number = Number.MAX_SAFE_INTEGER): number => {
  const sum = a + b;
  if (!Number.isFinite(sum) || sum >= cap) return cap;
  return sum < 0 ? 0 : sum;
};
const roundUsd = (v: number): number => {
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Number(Math.min(MAX_USD_CAP, v).toFixed(6));
};
const roundPct = (v: number): number => (Number.isFinite(v) && v > 0 ? Number(Math.min(100, v).toFixed(2)) : 0);
const pad2 = (v: number): string => String(v).padStart(2, "0");
const avgOrNull = (sum: number, count: number): number | null => {
  if (count <= 0 || !Number.isFinite(sum)) return null;
  const avg = Math.round(sum / count);
  return Number.isFinite(avg) ? Math.min(MAX_LATENCY_MS, avg) : null;
};

export function sanitizeLabel(raw: string, maxLen: number = MAX_LABEL_LEN): string {
  const redacted = redactSecrets(raw)
    .replace(SHORT_BEARER_PATTERN, "Bearer [redacted]")
    .replace(EMAIL_PATTERN, "[redacted-email]");
  return truncateCodePoints(redacted, maxLen);
}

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
    const direct = MODEL_REFERENCE_PRICING.get(modelName);
    if (direct) return direct;
    const base = resolveModelAndEffort(modelName, null).model;
    const byBase = MODEL_REFERENCE_PRICING.get(base);
    if (byBase) return byBase;
  }
  return BUCKET_FALLBACK_PRICING.get(bucket) ?? DEFAULT_GEMINI_PRICE;
}

export function estimateLogCostUsd(
  log: Pick<RequestLog, "model" | "bucket" | "promptTokens" | "completionTokens" | "cacheReadTokens">,
): LogCostEstimate {
  const prompt = clampTokenCount(log.promptTokens);
  const completion = clampTokenCount(log.completionTokens);
  const cacheRead = Math.min(clampTokenCount(log.cacheReadTokens), prompt);
  const uncachedPrompt = Math.max(0, prompt - cacheRead);
  const pricing = resolvePricing(log.model, resolveBucket(log.model, log.bucket));
  const est = (uncachedPrompt / 1_000_000) * pricing.inputPer1M
    + (cacheRead / 1_000_000) * pricing.cacheReadPer1M
    + (completion / 1_000_000) * pricing.outputPer1M;
  const saved = (cacheRead / 1_000_000) * Math.max(0, pricing.inputPer1M - pricing.cacheReadPer1M);
  return { estimatedUsd: roundUsd(est), cacheSavedUsd: roundUsd(saved) };
}

export function parseAnalyticsRange(raw: string | null | undefined): AnalyticsRange | null {
  if (raw === null || raw === undefined || raw === "") return "24h";
  return raw === "24h" || raw === "7d" || raw === "30d" ? raw : null;
}

export function rangeWindowConfig(
  range: AnalyticsRange,
  nowMs: number,
): { readonly bucketCount: number; readonly stepMs: number; readonly startMs: number } {
  const bucketCount = range === "24h" ? 24 : range === "7d" ? 7 : 30;
  const stepMs = range === "24h" ? HOUR_MS : DAY_MS;
  return { bucketCount, stepMs, startMs: nowMs - bucketCount * stepMs };
}

function formatBucketLabel(bucketMs: number, range: AnalyticsRange): string {
  const date = new Date(bucketMs);
  return range === "24h"
    ? `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`
    : `${pad2(date.getUTCMonth() + 1)}/${pad2(date.getUTCDate())}`;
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
  const configuredIds = new Set<string>();
  for (const a of accounts) {
    configuredIds.add(a.id);
    accountMap.set(`id:${a.id}`, {
      accountId: a.id, alias: sanitizeLabel(a.alias),
      requests: 0, success: 0, errors: 0, totalTokens: 0, cacheReadTokens: 0,
      stickyReuseCount: 0, latencySum: 0, latencyCount: 0, estimatedSavedUsd: 0,
    });
  }
  return {
    buckets, models: new Map(), accounts: accountMap, configuredIds,
    latencies: [], bucketCount, stepMs, startMs,
    totalRequests: 0, successRequests: 0, errorRequests: 0, failoverRequests: 0,
    promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheReadTokens: 0,
    stickyReuseCount: 0, estimatedSavedUsd: 0, cacheSavedUsd: 0, latencySum: 0,
  };
}

function resolveAccountTarget(acc: Accumulator, log: RequestLog): { readonly key: string; readonly accountId: string | null; readonly alias: string } {
  const hasId = typeof log.accountId === "string" && log.accountId.trim().length > 0;
  const hasAlias = typeof log.accountAlias === "string" && log.accountAlias.trim().length > 0;
  if (hasId) {
    const id = log.accountId!.trim();
    if (acc.configuredIds.has(id)) {
      return { key: `id:${id}`, accountId: id, alias: acc.accounts.get(`id:${id}`)?.alias ?? sanitizeLabel(hasAlias ? log.accountAlias!.trim() : id) };
    }
    return {
      key: `hist:${id}`,
      accountId: sanitizeLabel(id, MAX_MODEL_LABEL_LEN),
      alias: sanitizeLabel(hasAlias ? log.accountAlias!.trim() : id),
    };
  }
  if (hasAlias) {
    const rawAlias = log.accountAlias!.trim();
    return { key: `alias:${rawAlias}`, accountId: null, alias: sanitizeLabel(rawAlias) };
  }
  return { key: "unassigned", accountId: null, alias: "(unassigned)" };
}

function recordLog(acc: Accumulator, log: RequestLog, stamp: number): void {
  const cost = estimateLogCostUsd(log);
  const prompt = clampTokenCount(log.promptTokens);
  const completion = clampTokenCount(log.completionTokens);
  const rawTotal = clampTokenCount(log.totalTokens);
  const total = rawTotal > 0 ? rawTotal : safeAdd(prompt, completion);
  const cacheRead = Math.min(clampTokenCount(log.cacheReadTokens), prompt);
  const isSuccess = log.status === "success";
  const isError = log.status === "error" || log.status === "rate_limited";
  const latency = clampLatencyMs(log.latencyMs);

  acc.totalRequests = safeAdd(acc.totalRequests, 1);
  if (isSuccess) acc.successRequests = safeAdd(acc.successRequests, 1);
  else if (isError) acc.errorRequests = safeAdd(acc.errorRequests, 1);
  if (clampTokenCount(log.failoverAttempts) > 0) acc.failoverRequests = safeAdd(acc.failoverRequests, 1);
  acc.promptTokens = safeAdd(acc.promptTokens, prompt);
  acc.completionTokens = safeAdd(acc.completionTokens, completion);
  acc.totalTokens = safeAdd(acc.totalTokens, total);
  acc.cacheReadTokens = safeAdd(acc.cacheReadTokens, cacheRead);
  if (log.cacheReused === true) acc.stickyReuseCount = safeAdd(acc.stickyReuseCount, 1);
  acc.estimatedSavedUsd = safeAdd(acc.estimatedSavedUsd, cost.estimatedUsd, MAX_USD_CAP);
  acc.cacheSavedUsd = safeAdd(acc.cacheSavedUsd, cost.cacheSavedUsd, MAX_USD_CAP);
  if (latency !== null) { acc.latencies.push(latency); acc.latencySum = safeAdd(acc.latencySum, latency); }

  const bucketIdx = Math.min(acc.bucketCount - 1, Math.max(0, Math.floor((stamp - acc.startMs) / acc.stepMs)));
  const point = acc.buckets[bucketIdx];
  point.requests = safeAdd(point.requests, 1);
  if (isError) point.errors = safeAdd(point.errors, 1);
  point.totalTokens = safeAdd(point.totalTokens, total);
  point.cacheReadTokens = safeAdd(point.cacheReadTokens, cacheRead);
  point.estimatedSavedUsd = roundUsd(safeAdd(point.estimatedSavedUsd, cost.estimatedUsd, MAX_USD_CAP));

  const rawModel = log.model && log.model.trim().length > 0 ? log.model.trim() : "unknown";
  const modelKey = redactSecrets(rawModel).replace(SHORT_BEARER_PATTERN, "Bearer [redacted]").replace(EMAIL_PATTERN, "[redacted-email]");
  const safeModel = truncateCodePoints(modelKey, MAX_MODEL_LABEL_LEN);
  const m = acc.models.get(modelKey) ?? { model: safeModel, bucket: resolveBucket(rawModel, log.bucket), requests: 0, errors: 0, totalTokens: 0, exactTokens: 0n, cacheReadTokens: 0, latencySum: 0, latencyCount: 0, estimatedSavedUsd: 0 };
  m.requests = safeAdd(m.requests, 1);
  if (isError) m.errors = safeAdd(m.errors, 1);
  m.totalTokens = safeAdd(m.totalTokens, total);
  m.exactTokens += BigInt(total);
  m.cacheReadTokens = safeAdd(m.cacheReadTokens, cacheRead);
  m.estimatedSavedUsd = safeAdd(m.estimatedSavedUsd, cost.estimatedUsd, MAX_USD_CAP);
  if (latency !== null) { m.latencySum = safeAdd(m.latencySum, latency); m.latencyCount += 1; }
  acc.models.set(modelKey, m);

  const target = resolveAccountTarget(acc, log);
  const a = acc.accounts.get(target.key) ?? { accountId: target.accountId, alias: target.alias, requests: 0, success: 0, errors: 0, totalTokens: 0, cacheReadTokens: 0, stickyReuseCount: 0, latencySum: 0, latencyCount: 0, estimatedSavedUsd: 0 };
  a.requests = safeAdd(a.requests, 1);
  if (isSuccess) a.success = safeAdd(a.success, 1);
  else if (isError) a.errors = safeAdd(a.errors, 1);
  a.totalTokens = safeAdd(a.totalTokens, total);
  a.cacheReadTokens = safeAdd(a.cacheReadTokens, cacheRead);
  if (log.cacheReused === true) a.stickyReuseCount = safeAdd(a.stickyReuseCount, 1);
  a.estimatedSavedUsd = safeAdd(a.estimatedSavedUsd, cost.estimatedUsd, MAX_USD_CAP);
  if (latency !== null) { a.latencySum = safeAdd(a.latencySum, latency); a.latencyCount += 1; }
  acc.accounts.set(target.key, a);
}

function finalizeModels(map: Map<string, MutableModel>): AnalyticsModelRow[] {
  const entries = [...map.values()].sort((a, b) => {
    if (b.exactTokens !== a.exactTokens) return b.exactTokens > a.exactTokens ? 1 : -1;
    return b.requests - a.requests || a.model.localeCompare(b.model);
  });
  const totalTokensBig = entries.reduce((sum, m) => sum + m.exactTokens, 0n);
  const totalRequestsBig = entries.reduce((sum, m) => sum + BigInt(m.requests), 0n);
  return entries.map((m) => {
    const sharePct = totalTokensBig > 0n
      ? Number((m.exactTokens * 10000n + totalTokensBig / 2n) / totalTokensBig) / 100
      : totalRequestsBig > 0n
        ? Number((BigInt(m.requests) * 10000n + totalRequestsBig / 2n) / totalRequestsBig) / 100
        : 0;
    return {
      model: m.model, bucket: m.bucket, requests: m.requests, errors: m.errors,
      totalTokens: m.totalTokens, cacheReadTokens: m.cacheReadTokens,
      avgLatencyMs: avgOrNull(m.latencySum, m.latencyCount), estimatedSavedUsd: roundUsd(m.estimatedSavedUsd),
      sharePct: roundPct(sharePct),
    };
  });
}

function finalizeAccounts(map: Map<string, MutableAccount>): AnalyticsAccountRow[] {
  return [...map.values()]
    .map((a) => ({
      accountId: a.accountId, alias: a.alias, requests: a.requests, errors: a.errors,
      successRatePct: a.requests > 0 ? roundPct((a.success / a.requests) * 100) : 0,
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
    if (!Number.isFinite(stamp) || stamp < acc.startMs || stamp > nowMs) continue;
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
    byModel: finalizeModels(acc.models),
    byAccount: finalizeAccounts(acc.accounts),
  };
}
