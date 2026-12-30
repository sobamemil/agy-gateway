import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeAnalyticsReport,
  estimateLogCostUsd,
  parseAnalyticsRange,
  PRICING_NOTE,
} from "../core/analytics.js";
import type { Account, RequestLog } from "../core/types.js";
import { createTestHarness, seedAccount } from "./server-harness.js";

function makeAccount(id: string, alias: string, priority: number): Account {
  const nowIso = "2026-12-27T12:00:00.000Z";
  return {
    id,
    alias,
    email: null,
    planLabel: null,
    mode: "isolated",
    homePath: `/tmp/${id}`,
    proxyUrl: null,
    priority,
    status: "ok",
    statusReason: null,
    cooldownUntil: null,
    cooldownStartedAt: null,
    quota: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastUsedAt: null,
    lastRefreshAt: null,
    lastError: null,
    requestCount: 0,
  };
}

function makeLog(overrides: Partial<RequestLog> & { readonly id: number; readonly timestamp: string }): RequestLog {
  return {
    requestId: `req-${overrides.id}`,
    interface: "openai",
    model: "gemini-4-neon",
    bucket: "gemini",
    accountId: "acc-1",
    accountAlias: "primary",
    status: "success",
    httpStatus: 200,
    latencyMs: 500,
    promptTokens: 1000,
    completionTokens: 200,
    totalTokens: 1200,
    cacheReadTokens: 0,
    cacheReused: false,
    failoverAttempts: 0,
    attemptErrors: [],
    error: null,
    ...overrides,
  };
}

test("estimateLogCostUsd handles zero, effort suffixes, cache clamping, negative values, and fallbacks", () => {
  const zero = estimateLogCostUsd({ model: "gemini-4-neon", bucket: "gemini", promptTokens: 0, completionTokens: 0, cacheReadTokens: 0 });
  assert.deepEqual(zero, { estimatedUsd: 0, cacheSavedUsd: 0 });

  // gemini-4-neon: input 2.0, output 12.0, cacheRead 0.2 per 1M
  const standard = estimateLogCostUsd({
    model: "gemini-4-neon-high",
    bucket: "gemini",
    promptTokens: 1_000_000,
    completionTokens: 500_000,
    cacheReadTokens: 200_000,
  });
  // uncached 800k * 2.0 = 1.60, cache 200k * 0.2 = 0.04, output 500k * 12.0 = 6.00 => 7.64
  assert.equal(standard.estimatedUsd, 7.64);
  // cache saved: 200k * (2.0 - 0.2) = 0.36
  assert.equal(standard.cacheSavedUsd, 0.36);

  // Clamp cacheReadTokens <= promptTokens and guard negative/NaN inputs
  const clamped = estimateLogCostUsd({
    model: "claude-opus-5-5",
    bucket: "3p",
    promptTokens: 100_000,
    completionTokens: -50,
    cacheReadTokens: 999_999,
  });
  assert.equal(clamped.estimatedUsd, 0.15);
  assert.equal(clamped.cacheSavedUsd, 1.35);

  const fallback = estimateLogCostUsd({
    model: "custom-model",
    bucket: "3p",
    promptTokens: 1_000_000,
    completionTokens: 0,
    cacheReadTokens: 0,
  });
  assert.equal(fallback.estimatedUsd, 3);
  assert.equal(fallback.cacheSavedUsd, 0);
});

test("parseAnalyticsRange accepts 24h, 7d, 30d, default empty, and rejects invalid values", () => {
  assert.equal(parseAnalyticsRange(null), "24h");
  assert.equal(parseAnalyticsRange(undefined), "24h");
  assert.equal(parseAnalyticsRange(""), "24h");
  assert.equal(parseAnalyticsRange("24h"), "24h");
  assert.equal(parseAnalyticsRange("7d"), "7d");
  assert.equal(parseAnalyticsRange("30d"), "30d");
  assert.equal(parseAnalyticsRange("90d"), null);
  assert.equal(parseAnalyticsRange("week"), null);
});

test("computeAnalyticsReport aggregates 24h/7d/30d accurately, excludes lifecycle logs, and handles empty input", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [makeAccount("acc-1", "primary", 10), makeAccount("acc-2", "secondary", 20)];

  const empty = computeAnalyticsReport([], accounts, "24h", nowMs);
  assert.equal(empty.pricingNote, PRICING_NOTE);
  assert.equal(empty.timeseries.length, 24);
  assert.equal(empty.summary.totalRequests, 0);
  assert.equal(empty.summary.estimatedSavedUsd, 0);
  assert.equal(empty.summary.avgLatencyMs, null);
  assert.equal(empty.byAccount.length, 2);

  const logs: RequestLog[] = [
    makeLog({ id: 1, timestamp: "2026-12-27T11:15:00.000Z", model: "gemini-4-neon", accountId: "acc-1", accountAlias: "primary", latencyMs: 100, promptTokens: 2000, completionTokens: 500, totalTokens: 2500, cacheReadTokens: 1000, cacheReused: true }),
    makeLog({ id: 2, timestamp: "2026-12-27T11:45:00.000Z", model: "claude-sonnet-5-5", bucket: "3p", accountId: "acc-2", accountAlias: "secondary", latencyMs: 400, promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }),
    makeLog({ id: 3, timestamp: "2026-12-27T12:05:00.000Z", model: "gemini-4-neon", accountId: "acc-1", accountAlias: "primary", status: "error", httpStatus: 500, latencyMs: 1000, promptTokens: 0, completionTokens: 0, totalTokens: 0, failoverAttempts: 1 }),
    makeLog({ id: 4, timestamp: "2026-12-27T12:10:00.000Z", interface: "acp", status: "acp_started", latencyMs: 99999, promptTokens: 99999, totalTokens: 99999 }),
    makeLog({ id: 5, timestamp: "2026-12-27T12:11:00.000Z", interface: "acp", status: "acp_ended", latencyMs: 99999 }),
    makeLog({ id: 6, timestamp: "2026-12-27T12:12:00.000Z", interface: "acp", status: "acp_exit", latencyMs: 99999 }),
    makeLog({ id: 7, timestamp: "2026-12-24T10:00:00.000Z", model: "gemini-helium", accountId: "acc-1", accountAlias: "primary", latencyMs: 300, promptTokens: 1000, completionTokens: 1000, totalTokens: 2000 }),
    makeLog({ id: 8, timestamp: "2026-12-10T10:00:00.000Z", model: "gemini-4-hydrogen", accountId: "old-id", accountAlias: "legacy-alias", latencyMs: 250, promptTokens: 500, completionTokens: 500, totalTokens: 1000 }),
  ];

  const r24 = computeAnalyticsReport(logs, accounts, "24h", nowMs);
  assert.equal(r24.timeseries.length, 24);
  assert.equal(r24.summary.totalRequests, 3);
  assert.equal(r24.summary.successRequests, 2);
  assert.equal(r24.summary.errorRequests, 1);
  assert.equal(r24.summary.failoverRequests, 1);
  assert.equal(r24.summary.totalTokens, 4000);
  assert.equal(r24.summary.stickyReuseCount, 1);
  assert.equal(r24.summary.avgLatencyMs, 500);
  assert.equal(r24.summary.p50LatencyMs, 400);
  assert.equal(r24.summary.p95LatencyMs, 1000);
  const shareSum = r24.byModel.reduce((acc, row) => acc + row.sharePct, 0);
  assert.equal(Math.round(shareSum), 100);
  assert.equal(r24.byModel[0].model, "gemini-4-neon");

  const r7 = computeAnalyticsReport(logs, accounts, "7d", nowMs);
  assert.equal(r7.timeseries.length, 7);
  assert.equal(r7.summary.totalRequests, 4);

  const r30 = computeAnalyticsReport(logs, accounts, "30d", nowMs);
  assert.equal(r30.timeseries.length, 30);
  assert.equal(r30.summary.totalRequests, 5);
  assert.equal(r30.byAccount.some((row) => row.alias === "legacy-alias"), true);
});

test("B4 rolling window includes boundary log 23h45m ago and timeseries sums match summary", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [makeAccount("acc-1", "primary", 10)];
  const boundaryLog = makeLog({
    id: 101,
    timestamp: "2026-12-26T12:45:00.000Z", // 23h45m ago
    model: "gemini-4-neon",
    accountId: "acc-1",
    accountAlias: "primary",
    promptTokens: 500,
    completionTokens: 100,
    totalTokens: 600,
  });
  const report = computeAnalyticsReport([boundaryLog], accounts, "24h", nowMs);
  assert.equal(report.summary.totalRequests, 1);
  assert.equal(report.byModel[0]?.requests, 1);
  assert.equal(report.byAccount[0]?.requests, 1);
  assert.equal(report.timeseries[0]?.requests, 1);
  assert.equal(report.timeseries.reduce((sum, pt) => sum + pt.requests, 0), report.summary.totalRequests);
});

test("B5 account successRatePct excludes cancelled logs", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [makeAccount("acc-1", "primary", 10)];
  const cancelled = makeLog({
    id: 201,
    timestamp: "2026-12-27T12:00:00.000Z",
    status: "cancelled",
    accountId: "acc-1",
    accountAlias: "primary",
  });
  const report = computeAnalyticsReport([cancelled], accounts, "24h", nowMs);
  assert.equal(report.summary.totalRequests, 1);
  assert.equal(report.summary.successRatePct, 0);
  assert.equal(report.byAccount[0]?.requests, 1);
  assert.equal(report.byAccount[0]?.successRatePct, 0);
});

test("B6 redacts email-shaped and secret-shaped aliases, short Bearer tokens, unknown historical IDs, and ACP model strings", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [
    makeAccount("acc-email", "user@example.com", 10),
    makeAccount("acc-secret", "api_key=sk-1234567890abcdef", 20),
    makeAccount("acc-bearer", "Bearer abc123", 30),
  ];
  const logs = [
    makeLog({
      id: 301,
      timestamp: "2026-12-27T12:15:00.000Z",
      interface: "acp",
      model: "acp-token=ya29.supersecretvalue123456",
      accountId: "old-id",
      accountAlias: "owner@company.org",
    }),
    makeLog({
      id: 302,
      timestamp: "2026-12-27T12:20:00.000Z",
      interface: "acp",
      model: "gemini-4-neon",
      accountId: "leaked@example.com",
      accountAlias: null,
    }),
  ];
  const report = computeAnalyticsReport(logs, accounts, "24h", nowMs);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("user@example.com"), false);
  assert.equal(serialized.includes("owner@company.org"), false);
  assert.equal(serialized.includes("leaked@example.com"), false);
  assert.equal(serialized.includes("abc123"), false);
  assert.equal(serialized.includes("sk-1234567890abcdef"), false);
  assert.equal(serialized.includes("ya29.supersecretvalue123456"), false);
  assert.equal(serialized.includes("[redacted-email]"), true);
  assert.equal(serialized.includes("Bearer [redacted]"), true);
  assert.equal(serialized.includes("[REDACTED]"), true);
});

test("R2-1 rolling 24h bucket label preserves exact HH:MM minutes", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [makeAccount("acc-1", "primary", 10)];
  const log = makeLog({
    id: 350,
    timestamp: "2026-12-27T12:15:00.000Z",
    accountId: "acc-1",
    accountAlias: "primary",
  });
  const report = computeAnalyticsReport([log], accounts, "24h", nowMs);
  const lastBucket = report.timeseries[report.timeseries.length - 1];
  assert.equal(lastBucket?.label, "11:30");
  assert.equal(lastBucket?.requests, 1);
});

test("R2-2 distinct 85-char model names sharing 80-char prefix stay separate", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [makeAccount("acc-1", "primary", 10)];
  const prefix = `m-${"a".repeat(78)}`;
  assert.equal(prefix.length, 80);
  const modelA = `${prefix}-one!`;
  const modelB = `${prefix}-two!`;
  const report = computeAnalyticsReport(
    [
      makeLog({ id: 360, timestamp: "2026-12-27T12:10:00.000Z", model: modelA }),
      makeLog({ id: 361, timestamp: "2026-12-27T12:11:00.000Z", model: modelB }),
    ],
    accounts,
    "24h",
    nowMs,
  );
  assert.equal(report.byModel.length, 2);
  assert.deepEqual(new Set(report.byModel.map((r) => r.model)), new Set([modelA, modelB]));
});

test("R2-3 sharePct uses BigInt total so two MAX_SAFE_INTEGER models yield 50% each", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [makeAccount("acc-1", "primary", 10)];
  const report = computeAnalyticsReport(
    [
      makeLog({ id: 370, timestamp: "2026-12-27T12:10:00.000Z", model: "gemini-4-neon", promptTokens: Number.MAX_SAFE_INTEGER, completionTokens: 0, totalTokens: Number.MAX_SAFE_INTEGER }),
      makeLog({ id: 371, timestamp: "2026-12-27T12:11:00.000Z", model: "claude-sonnet-5-5", bucket: "3p", promptTokens: Number.MAX_SAFE_INTEGER, completionTokens: 0, totalTokens: Number.MAX_SAFE_INTEGER }),
    ],
    accounts,
    "24h",
    nowMs,
  );
  assert.equal(report.byModel.length, 2);
  assert.equal(report.byModel[0]?.sharePct, 50);
  assert.equal(report.byModel[1]?.sharePct, 50);
  assert.equal(report.byModel.reduce((s, r) => s + r.sharePct, 0) <= 100, true);
});

test("R3 final polish: Unicode email, 121-char model keys, BigInt multi-log ratios, and 1/1250 rounding", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const unicodeAcc = [makeAccount("acc-idn", "ops@bücher.example", 10)];
  const unicodeReport = computeAnalyticsReport([], unicodeAcc, "24h", nowMs);
  assert.equal(unicodeReport.byAccount[0]?.alias, "[redacted-email]");

  const prefix120 = `m-${"x".repeat(118)}`;
  const longModelReport = computeAnalyticsReport(
    [
      makeLog({ id: 401, timestamp: "2026-12-27T12:10:00.000Z", model: `${prefix120}A` }),
      makeLog({ id: 402, timestamp: "2026-12-27T12:11:00.000Z", model: `${prefix120}B` }),
    ],
    unicodeAcc,
    "24h",
    nowMs,
  );
  assert.equal(longModelReport.byModel.length, 2);

  const ratioReport = computeAnalyticsReport(
    [
      makeLog({ id: 410, timestamp: "2026-12-27T12:10:00.000Z", model: "model-a", promptTokens: Number.MAX_SAFE_INTEGER, completionTokens: 0, totalTokens: Number.MAX_SAFE_INTEGER }),
      makeLog({ id: 411, timestamp: "2026-12-27T12:11:00.000Z", model: "model-a", promptTokens: Number.MAX_SAFE_INTEGER, completionTokens: 0, totalTokens: Number.MAX_SAFE_INTEGER }),
      makeLog({ id: 412, timestamp: "2026-12-27T12:12:00.000Z", model: "model-b", promptTokens: Number.MAX_SAFE_INTEGER, completionTokens: 0, totalTokens: Number.MAX_SAFE_INTEGER }),
    ],
    unicodeAcc,
    "24h",
    nowMs,
  );
  assert.equal(ratioReport.byModel[0]?.model, "model-a");
  assert.equal(ratioReport.byModel[0]?.sharePct, 66.67);
  assert.equal(ratioReport.byModel[1]?.model, "model-b");
  assert.equal(ratioReport.byModel[1]?.sharePct, 33.33);

  const manyLogs = Array.from({ length: 1250 }, (_, i) =>
    makeLog({ id: 1000 + i, timestamp: "2026-12-27T12:10:00.000Z", model: `m-${i}`, promptTokens: 1, completionTokens: 0, totalTokens: 1 }),
  );
  const manyReport = computeAnalyticsReport(manyLogs, unicodeAcc, "24h", nowMs);
  assert.equal(manyReport.byModel[0]?.sharePct, 0.08);
  assert.equal(manyReport.byModel.reduce((s, r) => s + r.sharePct, 0) > 0, true);
});

test("B7 account named (unassigned) does not collide with unassigned routing failures", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [makeAccount("acc-literal", "(unassigned)", 10)];
  const logs = [
    makeLog({
      id: 401,
      timestamp: "2026-12-27T12:20:00.000Z",
      accountId: null,
      accountAlias: null,
      status: "error",
      httpStatus: 503,
    }),
  ];
  const report = computeAnalyticsReport(logs, accounts, "24h", nowMs);
  const realAccount = report.byAccount.find((row) => row.accountId === "acc-literal");
  const unassignedRow = report.byAccount.find((row) => row.accountId === null);
  assert.ok(realAccount);
  assert.ok(unassignedRow);
  assert.equal(realAccount.requests, 0);
  assert.equal(realAccount.errors, 0);
  assert.equal(unassignedRow.requests, 1);
  assert.equal(unassignedRow.errors, 1);
});

test("B8 clamps 1e308 overflow tokens and latency to finite JSON numbers", () => {
  const nowMs = Date.parse("2026-12-27T12:30:00.000Z");
  const accounts = [makeAccount("acc-1", "primary", 10)];
  const logs = [
    makeLog({ id: 501, timestamp: "2026-12-27T12:10:00.000Z", promptTokens: 1e308, completionTokens: 1e308, totalTokens: 1e308, latencyMs: 1e308 }),
    makeLog({ id: 502, timestamp: "2026-12-27T12:20:00.000Z", promptTokens: 1e308, completionTokens: 1e308, totalTokens: 1e308, latencyMs: 1e308 }),
  ];
  const report = computeAnalyticsReport(logs, accounts, "24h", nowMs);
  assert.equal(Number.isFinite(report.summary.totalTokens), true);
  assert.equal(Number.isFinite(report.summary.estimatedSavedUsd), true);
  assert.equal(report.summary.estimatedSavedUsd > 0, true);
  assert.equal(Number.isFinite(report.summary.avgLatencyMs), true);
  assert.equal(Number.isFinite(report.summary.p95LatencyMs), true);
  assert.equal(JSON.stringify(report).includes("null"), false);
});

test("B9 prototype keys constructor and toString fall back safely to bucket pricing", () => {
  for (const model of ["constructor", "toString", "__proto__"]) {
    const est = estimateLogCostUsd({
      model,
      bucket: "3p",
      promptTokens: 1_000_000,
      completionTokens: 0,
      cacheReadTokens: 0,
    });
    assert.equal(est.estimatedUsd, 3);
    assert.equal(est.cacheSavedUsd, 0);
  }
});

test("NB1 listRequestLogsSince returns newest rows first when bounded by limit", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    const now = harness.gateway.context.clock();
    for (let i = 1; i <= 4; i += 1) {
      harness.gateway.context.store.addRequestLog({
        requestId: `ord-${i}`,
        timestamp: new Date(now - (5 - i) * 1000).toISOString(),
        interface: "openai",
        model: "gemini-4-neon",
        bucket: "gemini",
        accountId: null,
        accountAlias: null,
        status: "success",
        httpStatus: 200,
        latencyMs: 100,
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        failoverAttempts: 0,
        attemptErrors: [],
        error: null,
      });
    }
    const latestTwo = harness.gateway.context.store.listRequestLogsSince(new Date(now - 60_000).toISOString(), 2);
    assert.deepEqual(latestTwo.map((row) => row.requestId), ["ord-4", "ord-3"]);
  } finally {
    await harness.close();
  }
});

test("HTTP GET /api/analytics validates range, enforces auth, and overview exposes authEnabled/modelsCount", async () => {
  const harness = await createTestHarness({ authToken: "secret-token-123", seedDefaultAccounts: false });
  try {
    const { account } = seedAccount(harness, "alpha", "alpha");
    harness.gateway.context.store.addRequestLog({
      requestId: "req-http-1",
      timestamp: new Date(harness.gateway.context.clock() - 30_000).toISOString(),
      interface: "openai",
      model: "gemini-4-neon",
      bucket: "gemini",
      accountId: account.id,
      accountAlias: account.alias,
      status: "success",
      httpStatus: 200,
      latencyMs: 420,
      promptTokens: 2000,
      completionTokens: 400,
      totalTokens: 2400,
      cacheReadTokens: 1000,
      cacheReused: true,
      failoverAttempts: 0,
      attemptErrors: [],
      error: null,
    });

    const unauth = await harness.http("/api/analytics?range=24h");
    assert.equal(unauth.status, 401);

    const authHeaders = { authorization: "Bearer secret-token-123" };
    const invalid = await harness.http("/api/analytics?range=1y", { headers: authHeaders });
    assert.equal(invalid.status, 400);

    const valid = await harness.http("/api/analytics?range=7d", { headers: authHeaders });
    assert.equal(valid.status, 200);
    const report = valid.body as { ok: boolean; range: string; summary: { totalRequests: number; totalTokens: number } };
    assert.equal(report.ok, true);
    assert.equal(report.range, "7d");
    assert.equal(report.summary.totalRequests, 1);
    assert.equal(report.summary.totalTokens, 2400);

    const overview = await harness.http("/api/overview", { headers: authHeaders });
    assert.equal(overview.status, 200);
    const ov = overview.body as { authEnabled: boolean; modelsCount: number; version: string };
    assert.equal(ov.version, "0.7.2");
    assert.equal(ov.authEnabled, true);
    assert.equal(ov.modelsCount, 6);
  } finally {
    await harness.close();
  }
});
