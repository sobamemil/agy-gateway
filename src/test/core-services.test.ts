import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { LoginRunnerLike } from "../cli/login-flow.js";
import { parseUsageJson } from "../core/quota.js";
import {
  DEFAULT_SETTINGS,
  type LoginStatusResult,
  type NewRequestLog,
  type QuotaSnapshot,
  type UsageFetchResult,
} from "../core/types.js";
import { AccountRefresher } from "../server/refresher.js";
import { UsagePoller } from "../server/poller.js";
import { GatewayStore } from "../store/db.js";
import { REAL_USAGE_PAYLOAD } from "./fakes.js";

const FIXED_NOW_MS = Date.UTC(2026, 11, 26, 12, 0, 0);
const FILE_MODE_MASK = 0o777;

interface ControlledState {
  hold: boolean;
  statusCalls: number;
  usageCalls: number;
  readonly gate: PromiseWithResolvers<LoginStatusResult>;
}

interface PollerFixture {
  readonly root: string;
  readonly store: GatewayStore;
  readonly state: ControlledState;
  readonly refresher: AccountRefresher;
  readonly poller: UsagePoller;
}

function makeLog(index: number): NewRequestLog {
  return {
    requestId: `req-${index}`,
    timestamp: new Date(FIXED_NOW_MS + index * 1000).toISOString(),
    interface: "openai",
    model: "gemini-4-neon",
    bucket: "gemini",
    accountId: "acc-alpha",
    accountAlias: "alpha",
    status: "success",
    httpStatus: 200,
    latencyMs: 10,
    promptTokens: 1,
    completionTokens: 2,
    totalTokens: 3,
    failoverAttempts: 0,
    attemptErrors: [],
    error: null,
  };
}

function createControlledState(): ControlledState {
  return {
    hold: true,
    statusCalls: 0,
    usageCalls: 0,
    gate: Promise.withResolvers<LoginStatusResult>(),
  };
}

function createControlledRunner(snapshot: QuotaSnapshot, state: ControlledState): LoginRunnerLike {
  return {
    binary: "/fake/agy",
    checkLoginStatus(): Promise<LoginStatusResult> {
      state.statusCalls += 1;
      return state.hold
        ? state.gate.promise
        : Promise.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." });
    },
    fetchUsage(): Promise<UsageFetchResult> {
      state.usageCalls += 1;
      return Promise.resolve({ ok: true, snapshot });
    },
  };
}

function createPollerFixture(nowMs: number): PollerFixture {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-poller-test-"));
  const store = new GatewayStore({ dbPath: join(root, "state.db") });
  const parsed = parseUsageJson(JSON.stringify(REAL_USAGE_PAYLOAD), nowMs);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  store.addAccount({
    id: "acc-alpha",
    alias: "alpha",
    mode: "isolated",
    homePath: join(root, "accounts", "alpha"),
    proxyUrl: null,
    status: "ok",
    statusReason: null,
    quota: null,
    createdAt: new Date(nowMs).toISOString(),
  });
  const state = createControlledState();
  const clock = (): number => nowMs;
  const refresher = new AccountRefresher(store, createControlledRunner(parsed.snapshot, state), clock);
  const poller = new UsagePoller(refresher, store, clock);
  return { root, store, state, refresher, poller };
}

test("GatewayStore: chmod 600, WAL mode, default settings, and bounded log retention", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-store-test-"));
  const dbPath = join(root, "state.db");
  const store = new GatewayStore({ dbPath, maxLogRows: 5 });
  try {
    assert.equal(statSync(dbPath).mode & FILE_MODE_MASK, 0o600);
    assert.deepEqual(store.getSettings(), DEFAULT_SETTINGS);
    for (let index = 1; index <= 8; index += 1) {
      store.addRequestLog(makeLog(index));
    }
    const logs = store.listRequestLogs({ limit: 500 });
    assert.deepEqual(logs.map((log) => log.requestId), ["req-8", "req-7", "req-6", "req-5", "req-4"]);
    const raw = new DatabaseSync(dbPath);
    try {
      const journal = raw.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      assert.equal(journal.journal_mode.toLowerCase(), "wal");
      const countRow = raw.prepare("SELECT COUNT(*) AS count FROM request_logs").get() as { count: number };
      assert.equal(countRow.count, 5);
    } finally {
      raw.close();
    }
    const totals = store.getLogTotalsSince(new Date(0).toISOString());
    assert.equal(totals.requests, 5);
    assert.equal(totals.totalTokens, 15);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("GatewayStore: legacy pre-v0.2 request_logs table is upgraded with cache columns", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-legacy-db-test-"));
  const dbPath = join(root, "state.db");
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      CREATE TABLE request_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        interface TEXT NOT NULL,
        model TEXT,
        bucket TEXT,
        account_id TEXT,
        account_alias TEXT,
        status TEXT NOT NULL,
        http_status INTEGER,
        latency_ms INTEGER,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        failover_attempts INTEGER NOT NULL DEFAULT 0,
        attempt_errors TEXT NOT NULL DEFAULT '[]',
        error TEXT
      );
    `);
    legacy
      .prepare(
        `INSERT INTO request_logs (
          request_id, timestamp, interface, model, bucket, account_id, account_alias, status, http_status,
          latency_ms, prompt_tokens, completion_tokens, total_tokens, failover_attempts, attempt_errors, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "legacy-1",
        new Date(FIXED_NOW_MS).toISOString(),
        "openai",
        "gemini-4-neon",
        "gemini",
        "acc-alpha",
        "alpha",
        "success",
        200,
        10,
        5,
        6,
        11,
        0,
        "[]",
        null,
      );
  } finally {
    legacy.close();
  }
  const store = new GatewayStore({ dbPath });
  try {
    const logs = store.listRequestLogs({ limit: 10 });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].requestId, "legacy-1");
    assert.equal(logs[0].cacheReadTokens, 0);
    assert.equal(logs[0].cacheReused, false);
    store.addRequestLog({ ...makeLog(2), cacheReadTokens: 7, cacheReused: true });
    const after = store.listRequestLogs({ limit: 10 });
    assert.equal(after.length, 2);
    assert.equal(after[0].cacheReadTokens, 7);
    assert.equal(after[0].cacheReused, true);
    assert.equal(store.getLogTotalsSince(new Date(0).toISOString()).totalCacheReadTokens, 7);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("AccountRefresher: concurrent refresh calls share one in-flight login/usage probe", async () => {
  const fixture = createPollerFixture(FIXED_NOW_MS);
  try {
    const first = fixture.refresher.refreshAccount("acc-alpha");
    const second = fixture.refresher.refreshAccount("acc-alpha");
    assert.equal(first, second);
    assert.equal(fixture.state.statusCalls, 1);
    assert.equal(fixture.refresher.isRefreshing("acc-alpha"), true);
    fixture.state.gate.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." });
    const refreshed = await first;
    assert.equal(refreshed.ok, true);
    assert.notEqual(refreshed.account?.quota, null);
    assert.equal(refreshed.account?.lastRefreshAt, new Date(FIXED_NOW_MS).toISOString());
    assert.equal(fixture.state.usageCalls, 1);
    assert.equal(fixture.refresher.isRefreshing("acc-alpha"), false);

    fixture.state.hold = false;
    const third = await fixture.refresher.refreshAccount("acc-alpha");
    assert.equal(third.ok, true);
    assert.equal(fixture.state.statusCalls, 2);
    assert.equal(fixture.state.usageCalls, 2);
  } finally {
    fixture.state.gate.resolve({ loggedIn: false, exitCode: 1, summary: "Test teardown." });
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("UsagePoller: concurrent ticks share one promise, never overlap, and adopt new poll intervals", async () => {
  const fixture = createPollerFixture(FIXED_NOW_MS);
  const { state, poller, store } = fixture;
  try {
    poller.start();
    const tickOne = poller.runTickNow();
    const tickTwo = poller.runTickNow();
    assert.equal(tickOne, tickTwo, "concurrent ticks must share the same in-flight promise");
    assert.equal(state.statusCalls, 1, "refresh-all must not overlap per account");
    const duringTick = poller.status();
    assert.equal(duringTick.running, true);
    assert.equal(duringTick.ticking, true);
    assert.equal(duringTick.intervalSec, DEFAULT_SETTINGS.usagePollIntervalSec);
    assert.equal(duringTick.nextRunAt, new Date(FIXED_NOW_MS + DEFAULT_SETTINGS.usagePollIntervalSec * 1000).toISOString());
    state.gate.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." });
    await Promise.all([tickOne, tickTwo]);
    assert.equal(state.statusCalls, 1);
    assert.equal(state.usageCalls, 1);
    const afterTick = poller.status();
    assert.equal(afterTick.ticking, false);
    assert.equal(afterTick.lastRunAt, new Date(FIXED_NOW_MS).toISOString());
    assert.equal(afterTick.nextRunAt, new Date(FIXED_NOW_MS + DEFAULT_SETTINGS.usagePollIntervalSec * 1000).toISOString());

    store.saveSettings({ ...DEFAULT_SETTINGS, usagePollIntervalSec: 60 });
    state.hold = false;
    poller.reschedule();
    const rescheduled = poller.status();
    assert.equal(rescheduled.intervalSec, 60);
    assert.equal(rescheduled.nextRunAt, new Date(FIXED_NOW_MS + 60_000).toISOString());
    await poller.runTickNow();
    assert.equal(state.statusCalls, 2);
    assert.equal(state.usageCalls, 2);
    assert.equal(poller.status().intervalSec, 60);
  } finally {
    state.gate.resolve({ loggedIn: false, exitCode: 1, summary: "Test teardown." });
    await poller.stop();
    assert.equal(poller.status().running, false);
    store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
