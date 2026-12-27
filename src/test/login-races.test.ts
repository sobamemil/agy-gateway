import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgyRunner } from "../cli/agy-runner.js";
import { buildIsolatedEnv } from "../cli/agy-env.js";
import { startInteractiveNoBrowserLogin, type LoginRunnerLike } from "../cli/login-flow.js";
import { parseUsageJson } from "../core/quota.js";
import type { LoginStatusResult } from "../core/types.js";
import { LoginManager } from "../server/login-manager.js";
import { GatewayStore } from "../store/db.js";
import { REAL_USAGE_PAYLOAD, installFakeAgy, successStreamEvents } from "./fakes.js";

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function writeFakeConfig(fake: ReturnType<typeof installFakeAgy>): void {
  fake.writeConfig({
    logFile: fake.logPath,
    usagePayload: REAL_USAGE_PAYLOAD,
    default: { autoAuth: true, login: { expectedCode: "good-code" }, print: { events: successStreamEvents(["unused"]) } },
  });
}

test("buildIsolatedEnv strips inherited proxy and host XDG variables before applying per-account proxy", () => {
  const homePath = "/tmp/agy-isolated-account";
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/custom/bin:/usr/bin",
    HOME: "/Users/host-example",
    HTTPS_PROXY: "http://host-proxy:1111",
    HTTP_PROXY: "http://host-proxy:1111",
    ALL_PROXY: "socks5://host-proxy:2222",
    NO_PROXY: "localhost,*.internal",
    https_proxy: "http://host-proxy:1111",
    http_proxy: "http://host-proxy:1111",
    all_proxy: "socks5://host-proxy:2222",
    no_proxy: "localhost,*.internal",
    XDG_CONFIG_HOME: "/Users/host-example/.config",
    XDG_STATE_HOME: "/Users/host-example/.local/state",
    XDG_CACHE_HOME: "/Users/host-example/.cache",
    XDG_DATA_HOME: "/Users/host-example/.local/share",
  };
  const withProxy = buildIsolatedEnv({ homePath, proxyUrl: "http://127.0.0.1:9999" }, baseEnv);
  assert.equal(withProxy.HOME, homePath);
  assert.equal(withProxy.PATH, "/custom/bin:/usr/bin");
  assert.equal(withProxy.HTTPS_PROXY, "http://127.0.0.1:9999");
  assert.equal(withProxy.HTTP_PROXY, "http://127.0.0.1:9999");
  assert.equal(withProxy.https_proxy, "http://127.0.0.1:9999");
  assert.equal(withProxy.http_proxy, "http://127.0.0.1:9999");
  for (const key of ["ALL_PROXY", "NO_PROXY", "all_proxy", "no_proxy"]) {
    assert.equal(withProxy[key], undefined, `${key} must be stripped`);
  }
  assert.equal(withProxy.XDG_CONFIG_HOME, join(homePath, ".config"));
  assert.equal(withProxy.XDG_STATE_HOME, join(homePath, ".local", "state"));
  assert.equal(withProxy.XDG_CACHE_HOME, join(homePath, ".cache"));
  assert.equal(withProxy.XDG_DATA_HOME, join(homePath, ".local", "share"));

  const direct = buildIsolatedEnv({ homePath, proxyUrl: null }, baseEnv);
  for (const key of [
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "all_proxy",
    "no_proxy",
  ]) {
    assert.equal(direct[key], undefined, `${key} must not leak from the host environment`);
  }
  assert.equal(baseEnv.HTTPS_PROXY, "http://host-proxy:1111", "baseEnv must not be mutated");
});

test("LoginManager cancelAll during in-flight start cancels and removes the session instead of storing it", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-login-race-"));
  const hostHome = join(root, "host-home");
  const accountsRoot = join(root, "gateway", "accounts");
  mkdirSync(hostHome, { recursive: true, mode: 0o700 });
  const fake = installFakeAgy(root);
  writeFakeConfig(fake);
  const store = new GatewayStore({ dbPath: join(root, "state.db") });
  try {
    const runner = new AgyRunner({ binary: fake.scriptPath, hostHome, accountsRoot, baseEnv: fake.env });
    const manager = new LoginManager({
      store,
      runner,
      hostHome,
      accountsRoot,
      baseEnv: fake.env,
      urlWaitMs: 2000,
      totalTimeoutMs: 10_000,
    });
    const startPromise = manager.start("race-cancel", null);
    await manager.cancelAll();
    await assert.rejects(startPromise, /closed/iu);
    assert.equal(manager.count(), 0);
    assert.equal(store.listAccounts().length, 0);
    assert.equal(existsSync(join(accountsRoot, "race-cancel")), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("interactive login cancel during submit never both inserts an account and deletes its isolated home", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-submit-race-"));
  const hostHome = join(root, "host-home");
  const accountsRoot = join(root, "accounts");
  mkdirSync(hostHome, { recursive: true, mode: 0o700 });
  const fake = installFakeAgy(root);
  writeFakeConfig(fake);
  const store = new GatewayStore({ dbPath: join(root, "state.db") });
  try {
    const parsed = parseUsageJson(JSON.stringify(REAL_USAGE_PAYLOAD), Date.now());
    assert.equal(parsed.ok, true);
    if (!parsed.ok) {
      return;
    }
    const gate = Promise.withResolvers<LoginStatusResult>();
    let statusCalls = 0;
    const runner: LoginRunnerLike = {
      binary: fake.scriptPath,
      checkLoginStatus(): Promise<LoginStatusResult> {
        statusCalls += 1;
        return gate.promise;
      },
      fetchUsage(): Promise<{ ok: true; snapshot: typeof parsed.snapshot }> {
        return Promise.resolve({ ok: true, snapshot: parsed.snapshot });
      },
    };
    const started = await startInteractiveNoBrowserLogin("race-cancel-submit", null, {
      store,
      runner,
      hostHome,
      accountsRoot,
      baseEnv: fake.env,
      urlWaitMs: 2000,
      totalTimeoutMs: 10_000,
    });
    assert.equal(started.ok, true);
    if (!started.ok) {
      return;
    }
    const homePath = started.handle.homePath;
    const submitPromise = started.handle.submitCode("good-code");
    const deadline = Date.now() + 1000;
    while (statusCalls === 0 && Date.now() < deadline) {
      await delay(5);
    }
    assert.equal(statusCalls, 1, "submit should reach login status check before cancel");
    const cancelPromise = started.handle.cancel();
    gate.resolve({ loggedIn: true, exitCode: 0, summary: "Signed in." });
    const [result] = await Promise.all([submitPromise, cancelPromise]);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "cancelled");
    }
    assert.equal(store.listAccounts().length, 0);
    assert.equal(existsSync(homePath), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
