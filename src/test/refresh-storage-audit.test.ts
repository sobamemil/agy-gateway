import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { LoginRunnerLike } from "../cli/login-flow.js";
import { parseUsageJson } from "../core/quota.js";
import type { LoginStatusResult, QuotaSnapshot, UsageFetchResult } from "../core/types.js";
import { AccountRefresher } from "../server/refresher.js";
import { GatewayStore } from "../store/db.js";
import { REAL_USAGE_PAYLOAD } from "./fakes.js";

const NOW_MS = Date.UTC(2026, 11, 26, 12, 0, 0);

interface ControlledRunner extends LoginRunnerLike {
  holdLogin: boolean;
  loginGate: PromiseWithResolvers<LoginStatusResult>;
  usageResult: UsageFetchResult;
}

function controlledRunner(snapshot: QuotaSnapshot): ControlledRunner {
  const runner: ControlledRunner = {
    binary: "/fake/agy",
    holdLogin: true,
    loginGate: Promise.withResolvers<LoginStatusResult>(),
    usageResult: { ok: true, snapshot },
    checkLoginStatus(): Promise<LoginStatusResult> {
      return runner.holdLogin
        ? runner.loginGate.promise
        : Promise.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." });
    },
    fetchUsage(): Promise<UsageFetchResult> {
      return Promise.resolve(runner.usageResult);
    },
  };
  return runner;
}

function createStore(root: string): GatewayStore {
  const store = new GatewayStore({ dbPath: join(root, "state.db") });
  store.addAccount({
    id: "acc-alpha",
    alias: "alpha",
    mode: "isolated",
    homePath: join(root, "accounts", "alpha"),
    proxyUrl: null,
    status: "ok",
    statusReason: null,
    quota: null,
    createdAt: new Date(NOW_MS).toISOString(),
  });
  return store;
}

function parseSnapshot(nowMs: number): QuotaSnapshot {
  const parsed = parseUsageJson(JSON.stringify(REAL_USAGE_PAYLOAD), nowMs);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.snapshot;
}

test("B7: refresh never overwrites paused status when login/usage completes after a pause", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-refresh-audit-"));
  const store = createStore(root);
  const runner = controlledRunner(parseSnapshot(NOW_MS));
  const refresher = new AccountRefresher(store, runner, () => NOW_MS);
  try {
    const pending = refresher.refreshAccount("acc-alpha");
    const paused = store.updateAccount(
      "acc-alpha",
      { status: "paused", statusReason: "Paused by user.", lastError: "Paused by user." },
      new Date(NOW_MS - 1000).toISOString(),
    );
    assert.equal(paused?.status, "paused");
    runner.holdLogin = false;
    runner.loginGate.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." });
    const result = await pending;
    assert.equal(result.ok, true);
    const stored = store.getAccount("acc-alpha");
    assert.equal(stored?.status, "paused");
    assert.equal(stored?.statusReason, "Paused by user.");
    assert.equal(stored?.lastError, "Paused by user.");
    assert.notEqual(stored?.quota, null, "usage snapshot still refreshes for paused rows");
    assert.equal(stored?.lastRefreshAt, new Date(NOW_MS).toISOString());
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("B7: refresh never overwrites tos_error status on success or authentication failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-refresh-tos-"));
  const store = createStore(root);
  const runner = controlledRunner(parseSnapshot(NOW_MS));
  const refresher = new AccountRefresher(store, runner, () => NOW_MS);
  try {
    const pending = refresher.refreshAccount("acc-alpha");
    store.updateAccount(
      "acc-alpha",
      { status: "tos_error", statusReason: "TOS block", lastError: "TOS block" },
      new Date(NOW_MS - 1000).toISOString(),
    );
    runner.holdLogin = false;
    runner.loginGate.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." });
    await pending;
    const afterSuccess = store.getAccount("acc-alpha");
    assert.equal(afterSuccess?.status, "tos_error");
    assert.equal(afterSuccess?.statusReason, "TOS block");
    assert.equal(afterSuccess?.lastError, "TOS block");
    assert.notEqual(afterSuccess?.quota, null);

    runner.usageResult = { ok: false, kind: "authentication", error: "401 login required" };
    runner.loginGate = Promise.withResolvers<LoginStatusResult>();
    runner.holdLogin = true;
    const failing = refresher.refreshAccount("acc-alpha");
    store.updateAccount(
      "acc-alpha",
      { status: "tos_error", statusReason: "Still blocked", lastError: "Still blocked" },
      new Date(NOW_MS + 1000).toISOString(),
    );
    runner.holdLogin = false;
    runner.loginGate.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." });
    await failing;
    const afterFailure = store.getAccount("acc-alpha");
    assert.equal(afterFailure?.status, "tos_error");
    assert.equal(afterFailure?.statusReason, "Still blocked");
    assert.equal(afterFailure?.lastError, "Still blocked");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("bonus: legacy accounts table gains cooldown_started_at and tracks cooldown start immutably", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-cooldown-migrate-"));
  const dbPath = join(root, "state.db");
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        alias TEXT NOT NULL UNIQUE,
        email TEXT,
        mode TEXT NOT NULL CHECK (mode IN ('host', 'isolated')),
        home_path TEXT NOT NULL,
        proxy_url TEXT,
        priority INTEGER NOT NULL,
        status TEXT NOT NULL,
        status_reason TEXT,
        cooldown_until TEXT,
        quota_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_used_at TEXT,
        last_refresh_at TEXT,
        last_error TEXT,
        request_count INTEGER NOT NULL DEFAULT 0
      );
    `);
    legacy
      .prepare(
        `INSERT INTO accounts (
          id, alias, email, mode, home_path, proxy_url, priority, status, status_reason,
          cooldown_until, quota_json, created_at, updated_at, last_used_at, last_refresh_at, last_error, request_count
        ) VALUES (?, ?, NULL, 'isolated', ?, NULL, 10, 'ok', NULL, NULL, NULL, ?, ?, NULL, NULL, NULL, 0)`,
      )
      .run(
        "acc-legacy",
        "legacy",
        join(root, "accounts", "legacy"),
        new Date(NOW_MS).toISOString(),
        new Date(NOW_MS).toISOString(),
      );
  } finally {
    legacy.close();
  }
  const store = new GatewayStore({ dbPath });
  try {
    const before = store.getAccount("acc-legacy");
    assert.equal(before?.cooldownStartedAt, null);
    const startedIso = new Date(NOW_MS).toISOString();
    const cooled = store.updateAccount(
      "acc-legacy",
      { cooldownUntil: new Date(NOW_MS + 60_000).toISOString() },
      startedIso,
    );
    assert.equal(cooled?.cooldownStartedAt, startedIso);
    const laterIso = new Date(NOW_MS + 10_000).toISOString();
    const touched = store.updateAccount("acc-legacy", { lastError: "later update" }, laterIso);
    assert.equal(touched?.cooldownStartedAt, startedIso, "unrelated updates keep cooldown_started_at");
    assert.equal(touched?.updatedAt, laterIso);
    const cleared = store.updateAccount("acc-legacy", { cooldownUntil: null }, laterIso);
    assert.equal(cleared?.cooldownStartedAt, null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
