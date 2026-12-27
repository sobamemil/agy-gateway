import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgyRunner } from "../cli/agy-runner.js";
import { successStreamEvents } from "./fakes.js";
import { latestLog } from "./chat-helpers.js";
import { createTestHarness, seedAccount } from "./server-harness.js";
import { installFakeAgy } from "./fakes.js";

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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

test("watchdog: silent hung agy triggers stream_idle_timeout, fails over pre-output to account 2, releases lease", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false, streamIdleTimeoutMs: 150, watchdogTickMs: 25 });
  try {
    seedAccount(harness, "alpha");
    seedAccount(harness, "beta");
    harness.configure({
      alpha: { autoAuth: true, print: { hang: true } },
      beta: { autoAuth: true, print: { events: successStreamEvents(["Beta recovery"]) } },
    });
    const startedAt = Date.now();
    const response = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Hang on alpha" }] },
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(response.status, 200);
    const body = response.body as { choices: { message: { content: string } }[] };
    assert.equal(body.choices[0].message.content, "Beta recovery");
    assert.equal(elapsedMs < 4000, true, `watchdog failover took ${elapsedMs}ms`);
    const calls = harness.printCalls();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call.home), ["alpha", "beta"]);
    await waitFor(() => !processAlive(calls[0].pid), 2500, `hung child pid ${calls[0].pid} to die`);
    const log = await latestLog(harness);
    assert.equal(log.status, "success");
    assert.equal(log.accountAlias, "beta");
    assert.equal(log.failoverAttempts, 1);
    assert.equal(log.attemptErrors.length, 1);
    assert.equal(log.attemptErrors[0].accountAlias, "alpha");
    assert.equal(log.attemptErrors[0].kind, "transient");
    assert.match(log.attemptErrors[0].message, /stream idle timeout|idle timeout/i);
    const overview = await harness.http("/api/overview");
    assert.equal((overview.body as { activeRequests: number }).activeRequests, 0);
    assert.equal(harness.gateway.context.tracker.total(), 0);
    const alpha = await harness.http("/api/accounts/acc-alpha");
    const alphaAccount = (alpha.body as { account: { activeConcurrency: number; lastError: string | null } }).account;
    assert.equal(alphaAccount.activeConcurrency, 0);
    assert.match(alphaAccount.lastError ?? "", /idle timeout/i);
  } finally {
    await harness.close();
  }
});

test("watchdog: single hung account returns 503 stream_idle_timeout and never leaks concurrency", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false, streamIdleTimeoutMs: 120, watchdogTickMs: 25 });
  try {
    seedAccount(harness, "alpha");
    harness.configure({ alpha: { autoAuth: true, print: { hang: true } } });
    const response = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Only account hangs" }] },
    });
    assert.equal(response.status, 503);
    const body = response.body as { error: { code: string; message: string; type: string } };
    assert.equal(body.error.code, "stream_idle_timeout");
    assert.equal(body.error.type, "api_error");
    assert.match(body.error.message, /idle timeout/i);
    assert.equal(harness.gateway.context.tracker.total(), 0);
    const call = harness.printCalls().at(-1);
    assert.notEqual(call, undefined);
    if (call !== undefined) {
      await waitFor(() => !processAlive(call.pid), 2500, `hung child pid ${call.pid} to die`);
    }
    const log = await latestLog(harness);
    assert.equal(log.status, "error");
    assert.match(log.error ?? "", /idle timeout/i);
    const overview = await harness.http("/api/overview");
    assert.equal((overview.body as { activeRequests: number }).activeRequests, 0);
  } finally {
    await harness.close();
  }
});

test("watchdog: host-sleep style clock jump rebases silence instead of false-killing", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-watchdog-"));
  const fake = installFakeAgy(root);
  const homePath = join(root, "watch-home");
  mkdirSync(homePath, { recursive: true, mode: 0o700 });
  const runner = new AgyRunner({
    binary: fake.scriptPath,
    hostHome: root,
    accountsRoot: join(root, "gateway", "accounts"),
    sandboxCwd: join(root, "gateway", "sandbox-cwd"),
    baseEnv: fake.env,
    printTimeoutMs: 5000,
    watchdogTickMs: 15,
  });
  try {
    fake.writeConfig({
      logFile: fake.logPath,
      usagePayload: null,
      default: { autoAuth: true, print: { hang: true } },
    });
    let offsetMs = 0;
    const nowMs = (): number => Date.now() + offsetMs;
    const run = runner.runPrintStream(
      { homePath, proxyUrl: null },
      { model: "gemini-4-neon", prompt: "hang through sleep", idleTimeoutMs: 300, watchdogTickMs: 15, nowMs },
    );
    let settled = false;
    const outcome = run.then((result) => {
      settled = true;
      return result;
    });
    await waitFor(() => fake.readCalls().some((call) => call.args.includes("stream-json")), 1500, "hung child spawn");
    const call = fake.readCalls().find((entry) => entry.args.includes("stream-json"));
    assert.notEqual(call, undefined);
    const pid = (call as { pid: number }).pid;
    await delay(50);
    offsetMs = 10_000; // wall-clock jumps 10s as if the laptop slept
    await delay(150);
    assert.equal(processAlive(pid), true, "clock jump must not trigger an immediate idle kill");
    assert.equal(settled, false, "child must still be running after the rebased silence window");
    const result = await Promise.race([outcome, delay(2000).then(() => null)]);
    assert.notEqual(result, null, "genuine silence after the jump still times out");
    assert.equal(result?.ok, false);
    if (result !== null && !result.ok) {
      assert.equal(result.code, "stream_idle_timeout");
      assert.match(result.error, /idle timeout/i);
    }
    await waitFor(() => !processAlive(pid), 2500, `hung child pid ${pid} to die`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watchdog: backward NTP clock jump also rebases silence instead of false-killing", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-watchdog-back-"));
  const fake = installFakeAgy(root);
  const homePath = join(root, "watch-home");
  mkdirSync(homePath, { recursive: true, mode: 0o700 });
  const runner = new AgyRunner({
    binary: fake.scriptPath,
    hostHome: root,
    accountsRoot: join(root, "gateway", "accounts"),
    sandboxCwd: join(root, "gateway", "sandbox-cwd"),
    baseEnv: fake.env,
    printTimeoutMs: 5000,
    watchdogTickMs: 15,
  });
  try {
    fake.writeConfig({
      logFile: fake.logPath,
      usagePayload: null,
      default: { autoAuth: true, print: { hang: true } },
    });
    let offsetMs = 0;
    const nowMs = (): number => Date.now() + offsetMs;
    const run = runner.runPrintStream(
      { homePath, proxyUrl: null },
      { model: "gemini-4-neon", prompt: "hang through backward jump", idleTimeoutMs: 300, watchdogTickMs: 15, nowMs },
    );
    let settled = false;
    const outcome = run.then((result) => {
      settled = true;
      return result;
    });
    await waitFor(() => fake.readCalls().some((call) => call.args.includes("stream-json")), 1500, "hung child spawn");
    const call = fake.readCalls().find((entry) => entry.args.includes("stream-json"));
    assert.notEqual(call, undefined);
    const pid = (call as { pid: number }).pid;
    await delay(50);
    offsetMs = -10_000; // wall-clock steps backward
    await delay(150);
    assert.equal(processAlive(pid), true, "backward clock jump must not trigger an immediate idle kill");
    assert.equal(settled, false, "child must still be running after the rebased silence window");
    const result = await Promise.race([outcome, delay(2000).then(() => null)]);
    assert.notEqual(result, null, "genuine silence after the backward jump still times out");
    assert.equal(result?.ok, false);
    if (result !== null && !result.ok) {
      assert.equal(result.code, "stream_idle_timeout");
      assert.match(result.error, /idle timeout/i);
    }
    await waitFor(() => !processAlive(pid), 2500, `hung child pid ${pid} to die`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
