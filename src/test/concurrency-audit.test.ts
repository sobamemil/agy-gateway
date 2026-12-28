import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { ConcurrencyTracker } from "../server/concurrency.js";
import { successStreamEvents } from "./fakes.js";
import { latestLog, type Completion, type ErrorEntry } from "./chat-helpers.js";
import { createTestHarness, seedAccount } from "./server-harness.js";

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  if (pid === undefined) {
    throw new Error("spawn did not return a pid");
  }
  return pid;
}

test("B5: concurrent requests reserve tracker capacity synchronously before warm ensureWarm awaits", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    seedAccount(harness, "alpha");
    harness.configure({
      alpha: {
        autoAuth: true,
        server: { active: false, startFails: false, startDelayMs: 150 },
        print: { events: successStreamEvents(["only one"]) },
      },
    });
    const settings = await harness.http("/api/settings", {
      method: "PATCH",
      body: { maxConcurrentPerAccount: 1 },
    });
    assert.equal(settings.status, 200);
    const [left, right] = await Promise.all([
      harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Reserve one" }] },
      }),
      harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Reserve two" }] },
      }),
    ]);
    const statuses = [left.status, right.status].sort();
    assert.deepEqual(statuses, [200, 429], "maxConcurrentPerAccount=1 must never over-subscribe");
    const success = left.status === 200 ? left : right;
    const rejected = left.status === 429 ? left : right;
    assert.equal((success.body as Completion).choices[0].message.content, "only one");
    assert.equal((rejected.body as ErrorEntry).error.code, "all_at_capacity");
    assert.equal(harness.gateway.context.tracker.total(), 0);
    const log = await latestLog(harness);
    assert.equal(log.status, "success");
  } finally {
    await harness.close();
  }
});

test("B5: ConcurrencyTracker prunes dead ACP PIDs and expires ACP leases after 30 minutes", async () => {
  const dead = await deadPid();
  const tracker = new ConcurrencyTracker();
  assert.equal(tracker.begin("acp:dead", "acc-dead", 1000, { kind: "acp", pid: dead }), true);
  assert.equal(tracker.snapshot(1000).get("acc-dead") ?? 0, 0, "dead pid is pruned immediately");
  assert.equal(tracker.begin("acp:ttl", "acc-beta", 0, { kind: "acp", pid: process.pid }), true);
  assert.equal(tracker.snapshot(29 * 60_000).get("acc-beta"), 1);
  assert.equal(tracker.snapshot(31 * 60_000).get("acc-beta") ?? 0, 0, "ACP TTL is 30 minutes");
  assert.equal(tracker.begin("http:long", "acc-gamma", 0), true);
  assert.equal(tracker.snapshot(31 * 60_000).get("acc-gamma"), 1, "HTTP lease keeps the longer TTL");
  assert.equal(tracker.begin("acp:custom", "acc-delta", 0, { kind: "acp", pid: process.pid, ttlMs: 1000 }), true);
  assert.equal(tracker.snapshot(1500).get("acc-delta") ?? 0, 0);
});

test("B5 E2E: ACP session_start with a dead pid is pruned from active concurrency", async () => {
  const harness = await createTestHarness();
  try {
    const dead = await deadPid();
    const startDead = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "session_start", sessionId: "sess-dead", accountId: "acc-alpha", pid: dead },
    });
    assert.equal(startDead.status, 202);
    const pruned = await harness.http("/api/accounts/acc-alpha");
    assert.equal((pruned.body as { account: { activeConcurrency: number } }).account.activeConcurrency, 0);
    const startAlive = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "session_start", sessionId: "sess-alive", accountId: "acc-alpha", pid: process.pid },
    });
    assert.equal(startAlive.status, 202);
    assert.deepEqual(harness.gateway.context.tracker.sessionSnapshot(), new Map([["acc-alpha", 1]]));
    const turn = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "turn_start", sessionId: "sess-alive", accountId: "acc-alpha", pid: process.pid },
    });
    assert.equal(turn.status, 202);
    const alive = await harness.http("/api/accounts/acc-alpha");
    assert.equal((alive.body as { account: { activeConcurrency: number } }).account.activeConcurrency, 1);
    const ended = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "session_end", sessionId: "sess-alive", accountId: "acc-alpha" },
    });
    assert.equal(ended.status, 202);
    const done = await harness.http("/api/accounts/acc-alpha");
    assert.equal((done.body as { account: { activeConcurrency: number } }).account.activeConcurrency, 0);
  } finally {
    await harness.close();
  }
});
