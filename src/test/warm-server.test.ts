import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgyRunner } from "../cli/agy-runner.js";
import { WarmServerManager, type WarmAccount } from "../cli/warm-server.js";
import { successStreamEvents, installFakeAgy } from "./fakes.js";
import { latestLog, lastPrintCall } from "./chat-helpers.js";
import { createTestHarness } from "./server-harness.js";

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await delay(10);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

interface WarmFixture {
  readonly root: string;
  readonly fake: ReturnType<typeof installFakeAgy>;
  readonly runner: AgyRunner;
  readonly manager: WarmServerManager;
  readonly isolated: WarmAccount;
  readonly host: WarmAccount;
}

function createWarmFixture(idleTimeoutMs: number = 60_000): WarmFixture {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-warm-"));
  const fake = installFakeAgy(root);
  mkdirSync(join(root, "accounts", "alpha"), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "host-home"), { recursive: true, mode: 0o700 });
  const runner = new AgyRunner({
    binary: fake.scriptPath,
    hostHome: join(root, "host-home"),
    accountsRoot: join(root, "accounts"),
    sandboxCwd: join(root, "gateway", "sandbox-cwd"),
    baseEnv: fake.env,
    printTimeoutMs: 5000,
  });
  const manager = new WarmServerManager({ runner, idleTimeoutMs });
  return {
    root,
    fake,
    runner,
    manager,
    isolated: { id: "acc-alpha", mode: "isolated", homePath: join(root, "accounts", "alpha"), proxyUrl: null },
    host: { id: "acc-host", mode: "host", homePath: join(root, "host-home"), proxyUrl: null },
  };
}

function serverCalls(fake: ReturnType<typeof installFakeAgy>): string[] {
  return fake
    .readCalls()
    .filter((call) => call.args[0] === "server")
    .map((call) => `${call.home}:${call.args[1]}`);
}

test("warm server: host mode is never touched; isolated start/status/reuse/idle-stop lifecycle works", async () => {
  const fixture = createWarmFixture(80);
  try {
    fixture.fake.writeConfig({
      logFile: fixture.fake.logPath,
      usagePayload: null,
      default: { autoAuth: true },
      homes: { alpha: { server: { active: false, startFails: false } } },
    });
    writeFileSync(join(fixture.host.homePath, ".gitconfig"), "fixture");
    assert.equal(await fixture.manager.ensureWarm(fixture.host), false);
    assert.deepEqual(serverCalls(fixture.fake), [], "host mode must never run agy server");

    assert.equal(await fixture.manager.ensureWarm(fixture.isolated), true);
    assert.ok(lstatSync(join(fixture.isolated.homePath, ".gitconfig")).isSymbolicLink());
    assert.deepEqual(serverCalls(fixture.fake), ["alpha:status", "alpha:start"], "inactive status triggers one start");
    assert.equal(fixture.manager.getStats().active, 1);
    assert.equal(await fixture.manager.ensureWarm(fixture.isolated), true);
    assert.deepEqual(serverCalls(fixture.fake), ["alpha:status", "alpha:start"], "active server is reused without probes");

    fixture.manager.release(fixture.isolated.id);
    fixture.manager.release(fixture.isolated.id);
    await waitFor(() => serverCalls(fixture.fake).includes("alpha:stop"), 1500, "idle stop command");
    assert.equal(fixture.manager.getStats().active, 0);
  } finally {
    await fixture.manager.stopAll();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("warm server: already-active status skips start, failed start is negatively cached, stopAll stops active only", async () => {
  const fixture = createWarmFixture(60_000);
  try {
    fixture.fake.writeConfig({
      logFile: fixture.fake.logPath,
      usagePayload: null,
      default: { autoAuth: true },
      homes: {
        alpha: { server: { active: true } },
        beta: { server: { startFails: true } },
      },
    });
    assert.equal(await fixture.manager.ensureWarm(fixture.isolated), true);
    assert.deepEqual(serverCalls(fixture.fake), ["alpha:status"], "already-active server skips start");
    fixture.manager.release(fixture.isolated.id);

    const beta: WarmAccount = { ...fixture.isolated, id: "acc-beta", homePath: join(fixture.root, "accounts", "beta") };
    mkdirSync(beta.homePath, { recursive: true, mode: 0o700 });
    assert.equal(await fixture.manager.ensureWarm(beta), false);
    assert.equal(await fixture.manager.ensureWarm(beta), false);
    assert.deepEqual(
      serverCalls(fixture.fake).filter((call) => call.startsWith("beta:")),
      ["beta:status", "beta:start"],
      "failed start is negatively cached",
    );

    await fixture.manager.stopAll();
    assert.equal(serverCalls(fixture.fake).includes("alpha:stop"), true);
    assert.equal(serverCalls(fixture.fake).includes("beta:stop"), false);
    assert.equal(fixture.manager.getStats().tracked, 0);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("warm server: idle expiry stop serializes with concurrent ensureWarm and stopAll", async () => {
  const fixture = createWarmFixture(60);
  try {
    fixture.fake.writeConfig({
      logFile: fixture.fake.logPath,
      usagePayload: null,
      default: { autoAuth: true },
      homes: { alpha: { server: { active: true, stopDelayMs: 180 } } },
    });
    assert.equal(await fixture.manager.ensureWarm(fixture.isolated), true);
    assert.deepEqual(serverCalls(fixture.fake), ["alpha:status"]);
    fixture.manager.release(fixture.isolated.id);
    await waitFor(() => serverCalls(fixture.fake).includes("alpha:stop"), 1500, "idle stop command started");
    const restart = fixture.manager.ensureWarm(fixture.isolated);
    await delay(30);
    assert.deepEqual(
      serverCalls(fixture.fake),
      ["alpha:status", "alpha:stop"],
      "ensureWarm must await the in-flight stop before probing",
    );
    assert.equal(await restart, true);
    assert.deepEqual(serverCalls(fixture.fake), ["alpha:status", "alpha:stop", "alpha:status"]);
    assert.equal(fixture.manager.getStats().active, 1);

    fixture.manager.release(fixture.isolated.id);
    await waitFor(
      () => serverCalls(fixture.fake).filter((call) => call === "alpha:stop").length >= 2,
      1500,
      "second idle stop command started",
    );
    let stopAllDone = false;
    const stopping = fixture.manager.stopAll().then(() => {
      stopAllDone = true;
    });
    await delay(40);
    assert.equal(stopAllDone, false, "stopAll must resolve only after the in-flight stop finishes");
    await stopping;
    assert.equal(fixture.manager.getStats().tracked, 0);
  } finally {
    await fixture.manager.stopAll();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("warm server: proxyUrl change while in-flight defers stop and uses no-server until drained", async () => {
  const fixture = createWarmFixture(60_000);
  try {
    fixture.fake.writeConfig({
      logFile: fixture.fake.logPath,
      usagePayload: null,
      default: { autoAuth: true },
      homes: { alpha: { server: { active: false } } },
    });
    assert.equal(await fixture.manager.ensureWarm(fixture.isolated), true);
    const proxied: WarmAccount = { ...fixture.isolated, proxyUrl: "http://127.0.0.1:8888" };
    assert.equal(
      await fixture.manager.ensureWarm(proxied),
      false,
      "active turn must keep old server; new request falls back to --no-server",
    );
    assert.deepEqual(serverCalls(fixture.fake), ["alpha:status", "alpha:start"], "no mid-turn stop");
    fixture.manager.release(fixture.isolated.id);
    await waitFor(() => serverCalls(fixture.fake).includes("alpha:stop"), 1500, "deferred stop after drain");
    assert.equal(await fixture.manager.ensureWarm(proxied), true);
    const calls = fixture.fake
      .readCalls()
      .filter((call) => call.args[0] === "server")
      .map((call) => `${call.args[1]}:${call.proxy ?? "none"}`);
    assert.deepEqual(calls, [
      "status:none",
      "start:none",
      "stop:none",
      "status:http://127.0.0.1:8888",
      "start:http://127.0.0.1:8888",
    ]);
    assert.equal(fixture.manager.getStats().active, 1);
    fixture.manager.release(fixture.isolated.id);
  } finally {
    await fixture.manager.stopAll();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("warm server: proxyUrl change while idle stops and restarts immediately, and markCold never drops tracking", async () => {
  const fixture = createWarmFixture(60_000);
  try {
    fixture.fake.writeConfig({
      logFile: fixture.fake.logPath,
      usagePayload: null,
      default: { autoAuth: true },
      homes: { alpha: { server: { active: false } } },
    });
    assert.equal(await fixture.manager.ensureWarm(fixture.isolated), true);
    fixture.manager.markCold(fixture.isolated.id);
    assert.deepEqual(serverCalls(fixture.fake), ["alpha:status", "alpha:start"], "stop waits for in-flight drain");
    fixture.manager.release(fixture.isolated.id);
    await waitFor(() => serverCalls(fixture.fake).includes("alpha:stop"), 1500, "markCold stops tracked server");
    assert.equal(fixture.manager.getStats().active, 0);
    assert.equal(fixture.manager.getStats().tracked, 1, "tracked entry is kept after markCold");

    fixture.fake.writeConfig({
      logFile: fixture.fake.logPath,
      usagePayload: null,
      default: { autoAuth: true },
      homes: { alpha: { server: { active: true } } },
    });
    const proxied: WarmAccount = { ...fixture.isolated, proxyUrl: "http://127.0.0.1:8888" };
    // force idle stop then ensure immediate proxy restart path
    const fresh = new WarmServerManager({
      runner: fixture.runner,
      idleTimeoutMs: 60_000,
      clock: () => Date.now() + 120_000,
    });
    fixture.fake.writeConfig({
      logFile: fixture.fake.logPath,
      usagePayload: null,
      default: { autoAuth: true },
      homes: { alpha: { server: { active: false } } },
    });
    assert.equal(await fresh.ensureWarm(fixture.isolated), true);
    fresh.release(fixture.isolated.id);
    assert.equal(await fresh.ensureWarm(proxied), true);
    const calls = fixture.fake
      .readCalls()
      .filter((call) => call.args[0] === "server")
      .map((call) => `${call.args[1]}:${call.proxy ?? "none"}`);
    assert.deepEqual(calls.slice(3), [
      "status:none",
      "start:none",
      "stop:none",
      "status:http://127.0.0.1:8888",
      "start:http://127.0.0.1:8888",
    ]);
    fresh.release(fixture.isolated.id);
    await fresh.stopAll();
  } finally {
    await fixture.manager.stopAll();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("warm server: --no-server attempt never releases another request's --server inFlight lease", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, server: { active: true }, print: { events: successStreamEvents(["Cold reply"]) } },
    });
    const ctx = harness.gateway.context;
    const releaseCalls: string[] = [];
    const originalEnsure = ctx.warm.ensureWarm.bind(ctx.warm);
    const originalRelease = ctx.warm.release.bind(ctx.warm);
    let forceCold = false;
    ctx.warm.ensureWarm = async (account) => {
      if (forceCold) {
        return false;
      }
      return originalEnsure(account);
    };
    ctx.warm.release = (accountId: string) => {
      releaseCalls.push(accountId);
      originalRelease(accountId);
    };
    try {
      const warm = await harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Warm first" }] },
      });
      assert.equal(warm.status, 200);
      assert.equal(lastPrintCall(harness).args.includes("--server"), true);
      assert.deepEqual(releaseCalls, ["acc-alpha"]);
      releaseCalls.length = 0;

      forceCold = true;
      const cold = await harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Cold second" }] },
      });
      assert.equal(cold.status, 200);
      assert.equal(lastPrintCall(harness).args.includes("--no-server"), true);
      assert.deepEqual(releaseCalls, [], "a --no-server attempt must not release a --server lease");
    } finally {
      ctx.warm.ensureWarm = originalEnsure;
      ctx.warm.release = originalRelease;
    }
  } finally {
    await harness.close();
  }
});

test("E2E warm server: deleting an isolated account stops its warm server before removing the home", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, server: { active: true }, print: { events: successStreamEvents(["Warm reply"]) } },
    });
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Warm first" }] },
    });
    assert.equal(first.status, 200);
    assert.equal(harness.gateway.context.warm.getStats().active, 1);
    const removed = await harness.http("/api/accounts/acc-alpha", { method: "DELETE" });
    assert.equal(removed.status, 200);
    const stopCalls = harness.fake
      .readCalls()
      .filter((call) => call.args[0] === "server" && call.home === "alpha" && call.args[1] === "stop");
    assert.equal(stopCalls.length, 1, "delete must stop the warm server before removing the home");
    assert.equal(harness.gateway.context.warm.getStats().active, 0);
    assert.equal(existsSync(join(harness.accountsRoot, "alpha")), false);
  } finally {
    await harness.close();
  }
});

test("E2E warm server: /v1 chat uses --server after warm start, reuses it, and pauses stop it", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: {
        autoAuth: true,
        server: { active: false, startFails: false },
        print: { events: successStreamEvents(["Warm reply"]) },
      },
      beta: {
        autoAuth: true,
        print: { events: successStreamEvents(["Beta reply"]) },
      },
    });
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Warm first" }] },
    });
    assert.equal(first.status, 200);
    const firstCall = lastPrintCall(harness);
    assert.equal(firstCall.home, "alpha");
    assert.equal(firstCall.args.includes("--server"), true);
    assert.equal(firstCall.args.includes("--no-server"), false);
    const serverLog = harness.fake.readCalls().filter((call) => call.args[0] === "server");
    assert.deepEqual(
      serverLog.map((call) => `${call.home}:${call.args[1]}`),
      ["alpha:status", "alpha:start"],
    );

    const second = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Warm second" }] },
    });
    assert.equal(second.status, 200);
    assert.equal(lastPrintCall(harness).args.includes("--server"), true);
    assert.equal(
      harness.fake.readCalls().filter((call) => call.args[0] === "server").length,
      2,
      "second request reuses the active warm server without status/start probes",
    );

    const pause = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { status: "paused" } });
    assert.equal(pause.status, 200);
    await waitFor(
      () => harness.fake.readCalls().some((call) => call.args[0] === "server" && call.home === "alpha" && call.args[1] === "stop"),
      1500,
      "pause to stop the isolated warm server",
    );
    await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { status: "ok" } });
    assert.equal((await latestLog(harness)).status, "success");
  } finally {
    await harness.close();
  }
});

test("E2E warm server: pre-output --server failure falls back to --no-server on the same account", async () => {
  const fallbackHarness = await createTestHarness();
  try {
    fallbackHarness.configure({
      alpha: {
        autoAuth: true,
        server: { active: false, startFails: false },
        print: {
          failOnServer: true,
          serverFailStderr: "shared server crashed\n",
          events: successStreamEvents(["Cold fallback reply"]),
        },
      },
    });
    const response = await fallbackHarness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Warm fail fallback" }] },
    });
    assert.equal(response.status, 200);
    const body = response.body as { choices: { message: { content: string } }[] };
    assert.equal(body.choices[0].message.content, "Cold fallback reply");
    const calls = fallbackHarness.printCalls();
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.includes("--server"), true);
    assert.equal(calls[1].args.includes("--no-server"), true);
    assert.equal(calls[1].args.includes("--conversation"), false);
    assert.equal(calls[0].home, "alpha");
    assert.equal(calls[1].home, "alpha");
    const log = await latestLog(fallbackHarness);
    assert.equal(log.status, "success");
    assert.equal(log.accountAlias, "alpha");
    assert.equal(log.failoverAttempts, 0);
    assert.equal(fallbackHarness.gateway.context.warm.getStats().active, 0, "failed --server is marked cold");
  } finally {
    await fallbackHarness.close();
  }
});
