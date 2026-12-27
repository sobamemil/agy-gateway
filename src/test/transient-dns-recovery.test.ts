import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgyRunner } from "../cli/agy-runner.js";
import type { LoginRunnerLike } from "../cli/login-flow.js";
import { classifyAgyError, parseUsageJson } from "../core/quota.js";
import type { LoginStatusResult, UsageFetchResult } from "../core/types.js";
import { UsagePoller } from "../server/poller.js";
import { AccountRefresher } from "../server/refresher.js";
import { GatewayStore } from "../store/db.js";
import { REAL_USAGE_PAYLOAD } from "./fakes.js";

const NOW_MS = Date.UTC(2026, 11, 27, 12, 0, 0);

function writeFakeAgy(root: string, body: string): string {
  const scriptPath = join(root, "fake-agy.sh");
  writeFileSync(scriptPath, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("classifyAgyError classifies DNS and transport failures as transient even when mentioning credentials or oauth2", () => {
  const transientSamples = [
    'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host',
    "getaddrinfo ENOTFOUND oauth2.googleapis.com",
    "getaddrinfo EAI_AGAIN api.example.com",
    "connect ENETUNREACH 142.250.1.1:443",
    "connect EHOSTUNREACH 142.250.1.1:443",
    "read ECONNABORTED while refreshing credentials",
    "net/http: TLS handshake timeout",
    "network is unreachable",
    "temporary failure in name resolution",
    "read tcp 127.0.0.1:1234: connection reset by peer",
    'Post "https://oauth2.googleapis.com/token": EOF',
    "Failed to reauthenticate: dial tcp: lookup oauth2.googleapis.com: no such host",
    "503 Service Unavailable, please try again",
  ];
  for (const sample of transientSamples) {
    const result = classifyAgyError(sample, 1);
    assert.equal(result.kind, "transient", sample);
    assert.equal(result.failoverEligible, true, sample);
    assert.equal(result.cooldownEligible, false, sample);
  }

  const authSamples = [
    "401 unauthenticated: login required",
    "not signed in",
    "invalid credentials",
    "invalid_grant: token has been revoked",
    "token expired",
    "401 invalid credentials: EOF",
    "not signed in: request timed out",
    "Account needs to reauthenticate",
    "Please reauthenticate and try again.",
  ];
  for (const sample of authSamples) {
    const result = classifyAgyError(sample, 1);
    assert.equal(result.kind, "authentication", sample);
    assert.equal(result.failoverEligible, true, sample);
    assert.equal(result.cooldownEligible, false, sample);
  }
});

test("AgyRunner.checkLoginStatus classifies wake DNS failures as transient and genuine auth errors as authentication", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-dns-runner-"));
  try {
    const dnsScript = writeFakeAgy(
      root,
      'echo \'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host\' >&2\nexit 1',
    );
    const dnsRunner = new AgyRunner({ binary: dnsScript, hostHome: root, accountsRoot: join(root, "accounts"), sandboxCwd: join(root, "cwd") });
    const dnsResult = await dnsRunner.checkLoginStatus({ homePath: join(root, "accounts", "a"), proxyUrl: null });
    assert.equal(dnsResult.loggedIn, false);
    assert.equal(dnsResult.kind, "transient");

    const authScript = writeFakeAgy(root, "echo 'Error: not signed in' >&2\nexit 1");
    const authRunner = new AgyRunner({ binary: authScript, hostHome: root, accountsRoot: join(root, "accounts"), sandboxCwd: join(root, "cwd") });
    const authResult = await authRunner.checkLoginStatus({ homePath: join(root, "accounts", "a"), proxyUrl: null });
    assert.equal(authResult.loggedIn, false);
    assert.equal(authResult.kind, "authentication");

    const missingRunner = new AgyRunner({ binary: join(root, "does-not-exist-agy"), hostHome: root, accountsRoot: join(root, "accounts"), sandboxCwd: join(root, "cwd") });
    const missingResult = await missingRunner.checkLoginStatus({ homePath: join(root, "accounts", "a"), proxyUrl: null });
    assert.equal(missingResult.loggedIn, false);
    assert.equal(missingResult.kind, "unknown");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AccountRefresher preserves account status on transient or rate_limit login failures and marks needs_login on auth failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-dns-refresh-"));
  const store = new GatewayStore({ dbPath: join(root, "state.db") });
  const parsed = parseUsageJson(JSON.stringify(REAL_USAGE_PAYLOAD), NOW_MS);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  let nextLogin: LoginStatusResult = { loggedIn: false, exitCode: 1, kind: "transient", summary: "no such host" };
  let nextUsage: UsageFetchResult = { ok: true, snapshot: parsed.snapshot };
  const runner: LoginRunnerLike = {
    binary: "/fake/agy",
    checkLoginStatus: () => Promise.resolve(nextLogin),
    fetchUsage: () => Promise.resolve(nextUsage),
  };
  const refresher = new AccountRefresher(store, runner, () => NOW_MS);
  try {
    store.addAccount({
      id: "acc-ok",
      alias: "ok-acc",
      mode: "isolated",
      homePath: join(root, "accounts", "ok"),
      proxyUrl: null,
      status: "ok",
      statusReason: null,
      quota: parsed.snapshot,
      createdAt: new Date(NOW_MS).toISOString(),
    });
    const afterTransient = await refresher.refreshAccount("acc-ok");
    assert.equal(afterTransient.ok, false);
    assert.equal(store.getAccount("acc-ok")?.status, "ok");

    nextLogin = { loggedIn: false, exitCode: 1, kind: "rate_limit", summary: "429 too many requests" };
    await refresher.refreshAccount("acc-ok");
    assert.equal(store.getAccount("acc-ok")?.status, "ok");

    nextLogin = { loggedIn: false, exitCode: 1, kind: "tos_violation", summary: "TOS_VIOLATION" };
    await refresher.refreshAccount("acc-ok");
    assert.equal(store.getAccount("acc-ok")?.status, "tos_error");

    store.updateAccount("acc-ok", { status: "ok" }, new Date(NOW_MS + 1000).toISOString());
    nextLogin = { loggedIn: false, exitCode: 1, kind: "authentication", summary: "not signed in" };
    await refresher.refreshAccount("acc-ok");
    assert.equal(store.getAccount("acc-ok")?.status, "needs_login");

    nextLogin = { loggedIn: false, exitCode: 1, kind: "transient", summary: "dial tcp timeout" };
    await refresher.refreshAccount("acc-ok");
    assert.equal(store.getAccount("acc-ok")?.status, "needs_login");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent transient refresh failure does not overwrite needs_login written while login check was pending", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-dns-race-"));
  const store = new GatewayStore({ dbPath: join(root, "state.db") });
  const parsed = parseUsageJson(JSON.stringify(REAL_USAGE_PAYLOAD), NOW_MS);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const loginGate = Promise.withResolvers<LoginStatusResult>();
  let usageResult: UsageFetchResult = { ok: false, kind: "transient", error: "dial tcp: no such host" };
  const runner: LoginRunnerLike = {
    binary: "/fake/agy",
    checkLoginStatus: () => loginGate.promise,
    fetchUsage: () => Promise.resolve(usageResult),
  };
  const refresher = new AccountRefresher(store, runner, () => NOW_MS);
  try {
    store.addAccount({
      id: "acc-race",
      alias: "race-acc",
      mode: "isolated",
      homePath: join(root, "accounts", "race"),
      proxyUrl: null,
      status: "ok",
      statusReason: null,
      quota: parsed.snapshot,
      createdAt: new Date(NOW_MS).toISOString(),
    });
    const pending = refresher.refreshAccount("acc-race");
    store.updateAccount(
      "acc-race",
      { status: "needs_login", statusReason: "Genuine 401 from chat", lastError: "401 login required" },
      new Date(NOW_MS + 500).toISOString(),
    );
    loginGate.resolve({ loggedIn: false, exitCode: 1, kind: "transient", summary: "dial tcp: no such host" });
    await pending;
    const afterLoginRace = store.getAccount("acc-race");
    assert.equal(afterLoginRace?.status, "needs_login");
    assert.equal(afterLoginRace?.statusReason, "Genuine 401 from chat");

    const usageGate = Promise.withResolvers<UsageFetchResult>();
    const usageRunner: LoginRunnerLike = {
      binary: "/fake/agy",
      checkLoginStatus: () => Promise.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." }),
      fetchUsage: () => usageGate.promise,
    };
    const usageRefresher = new AccountRefresher(store, usageRunner, () => NOW_MS + 1000);
    store.updateAccount("acc-race", { status: "ok", statusReason: null }, new Date(NOW_MS + 800).toISOString());
    const pendingUsage = usageRefresher.refreshAccount("acc-race");
    store.updateAccount(
      "acc-race",
      { status: "needs_login", statusReason: "401 during usage", lastError: "401 login required" },
      new Date(NOW_MS + 900).toISOString(),
    );
    usageResult = { ok: false, kind: "rate_limit", error: "429 too many requests" };
    usageGate.resolve(usageResult);
    await pendingUsage;
    const afterUsageRace = store.getAccount("acc-race");
    assert.equal(afterUsageRace?.status, "needs_login");
    assert.equal(afterUsageRace?.statusReason, "401 during usage");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("UsagePoller polls error accounts so they can self-heal after transient failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-poller-heal-"));
  const store = new GatewayStore({ dbPath: join(root, "state.db") });
  const parsed = parseUsageJson(JSON.stringify(REAL_USAGE_PAYLOAD), NOW_MS);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const runner: LoginRunnerLike = {
    binary: "/fake/agy",
    checkLoginStatus: () => Promise.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." }),
    fetchUsage: () => Promise.resolve({ ok: true, snapshot: parsed.snapshot }),
  };
  const refresher = new AccountRefresher(store, runner, () => NOW_MS);
  const poller = new UsagePoller(refresher, store, () => NOW_MS);
  try {
    store.addAccount({
      id: "acc-err",
      alias: "err-acc",
      mode: "isolated",
      homePath: join(root, "accounts", "err"),
      proxyUrl: null,
      status: "error",
      statusReason: "Temporary error",
      quota: null,
      createdAt: new Date(NOW_MS).toISOString(),
    });
    poller.start();
    await poller.runTickNow();
    assert.equal(store.getAccount("acc-err")?.status, "ok");
  } finally {
    await poller.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
