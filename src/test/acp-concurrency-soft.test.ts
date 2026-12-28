import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { postAcpEvent } from "../acp/daemon-client.js";
import { ConcurrencyTracker } from "../server/concurrency.js";
import { createTestHarness, seedAccount } from "./server-harness.js";

async function gateway(t: TestContext, twoAccounts = false) {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  t.after(() => harness.close());
  const { tracker, store } = harness.gateway.context;
  const { account } = seedAccount(harness, "alpha");
  if (twoAccounts) {
    seedAccount(harness, "beta");
    store.updateAccount("acc-beta", { quota: account.quota });
  }
  const settings = await harness.http("/api/settings", { method: "PATCH",
    body: { maxConcurrentPerAccount: 1, reservePct: 0 } });
  assert.equal(settings.status, 200);
  async function open(sessionId: string) {
    const result = await harness.http("/api/router/select", { method: "POST",
      body: { interface: "acp", sessionId, reserve: true, pid: process.pid } });
    assert.equal(result.status, 200);
    const body = result.body as { ok: boolean; reserved: boolean; account: { alias: string }; reason: string };
    assert.ok(body.ok && body.reserved, body.reason);
    return body;
  }
  const event = async (event: string, sessionId: string, accountId = account.id) =>
    (await harness.http("/api/events/acp", { method: "POST",
      body: { event, sessionId, accountId, bucket: "gemini", errorKind: "transient", pid: process.pid } })).status;
  const chat = () => harness.http("/v1/chat/completions", { method: "POST",
    body: { model: "gemini-4-neon", messages: [{ role: "user", content: "hello" }] } });
  return { open, event, chat, tracker, harness };
}

test("five idle ACP tabs on one account leave the HTTP slot free", async t => {
  const { open, chat, tracker } = await gateway(t);
  await Promise.all(Array.from({ length: 5 }, (_, index) => open("idle-" + index)));
  assert.equal(tracker.total(), 0);
  assert.equal(tracker.sessionSnapshot().get("acc-alpha"), 5);
  assert.equal((await chat()).status, 200);
});

test("idle ACP reservations spread between equal accounts", async t => {
  const { open, tracker } = await gateway(t, true);
  assert.equal((await open("first")).account.alias, "alpha");
  assert.equal((await open("second")).account.alias, "beta");
  assert.equal(tracker.total(), 0);
  assert.deepEqual(tracker.sessionSnapshot(), new Map([["acc-alpha", 1], ["acc-beta", 1]]));
});

test("successive ACP turns share strict HTTP capacity while ACP admission stays open", async t => {
  const { open, event, chat, tracker, harness } = await gateway(t);
  await open("sticky");
  for (const index of [1, 2]) {
    assert.equal(await event("turn_start", "sticky"), 202);
    assert.equal(await event("turn_start", "sticky"), 202);
    assert.equal(tracker.total(), 1);
    assert.equal((await open("extra-" + index)).reason, "auto_soft_capacity");
    const strict = await harness.http("/api/router/select", { method: "POST", body: { interface: "rest" } });
    assert.equal((strict.body as { reason: string }).reason, "all_at_capacity");
    const blocked = await chat();
    assert.equal(blocked.status, 429);
    assert.equal((blocked.body as { error: { code: string } }).error.code, "all_at_capacity");
    assert.equal(await event("turn_end", "sticky"), 202);
    assert.equal(await event("turn_end", "sticky"), 202);
    assert.equal(tracker.total(), 0);
    assert.equal((await chat()).status, 200);
  }
});

test("turn and terminal events enforce ownership and completion cannot revive a lease", async t => {
  const { open, event, tracker } = await gateway(t);
  for (const terminal of ["session_release", "session_end", "account_error"]) {
    await open(terminal);
    for (const name of ["turn_start", "turn_end"]) {
      assert.equal(await event(name, ""), 400);
      assert.equal(await event(name, terminal, ""), 400);
    }
    assert.equal(await event("turn_start", terminal), 202);
    for (const name of ["session_start", "turn_start", "turn_end", terminal]) {
      assert.equal(await event(name, terminal, "acc-beta"), 409);
    }
    assert.equal(tracker.total(), 1);
    assert.equal(await event(terminal, terminal), 202);
    assert.equal(await event(terminal, terminal), 202);
    assert.equal(await event("turn_start", terminal), 409);
    assert.equal(tracker.total(), 0);
    assert.equal(tracker.sessionSnapshot().size, 0);
  }
});

test("session activity extends expiry and stale or dead sessions drop their turn", async () => {
  const tracker = new ConcurrencyTracker();
  assert.ok(tracker.beginSession("tab", "a", 0, { ttlMs: 500 }));
  assert.ok(tracker.beginSession("tab", "a", 1));
  assert.equal(tracker.beginSession("tab", "b", 2), false);
  assert.equal(tracker.touchSession("tab", "b", 300), false);
  assert.ok(tracker.touchSession("tab", "a", 400));
  assert.ok(tracker.begin("acp-turn:tab", "a", 400));
  assert.equal(tracker.endSession("tab", "b"), false);
  assert.equal(tracker.completeSession("tab", 600, "b"), false);
  assert.equal(tracker.sessionAccountIdOf("tab", 800), "a");
  assert.equal(tracker.total(800), 1);
  assert.equal(tracker.total(901), 0);
  assert.equal(tracker.sessionSnapshot(901).size, 0);

  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  const pid = child.pid;
  assert.ok(pid);
  const closed = once(child, "close");
  tracker.beginSession("live", "a", 1000, { pid });
  tracker.begin("acp-turn:live", "a", 1000, { kind: "acp" });
  child.stdin.end();
  await closed;
  assert.equal(tracker.sessionAccountIdOf("live", 1001), null);
  assert.equal(tracker.sessionSnapshot(1001).size, 0);
  assert.equal(tracker.total(1001), 0);
});

test("when both accounts are busy ACP picks the one with fewer active turns", async t => {
  const { open, event, tracker } = await gateway(t, true);
  assert.equal((await open("one")).account.alias, "alpha");
  assert.equal((await open("two")).account.alias, "beta");
  assert.equal((await open("three")).account.alias, "alpha");
  assert.equal(await event("turn_start", "one"), 202);
  assert.equal(await event("turn_start", "two", "acc-beta"), 202);
  assert.equal(await event("turn_start", "three"), 202);
  assert.equal(tracker.total(), 3);
  const next = await open("four");
  assert.equal(next.reason, "auto_soft_capacity");
  assert.equal(next.account.alias, "beta");
});

test("the client restores an expired idle session without reopening a completed session", async t => {
  const harness = await createTestHarness({ clock: () => 31 * 60_000 });
  t.after(() => harness.close());
  const { tracker } = harness.gateway.context;
  const event = { sessionId: "idle", accountId: "acc-alpha", bucket: "auto", event: "turn_start", pid: process.pid } as const;
  tracker.beginSession(event.sessionId, event.accountId, 0);
  assert.equal(await postAcpEvent(harness.baseUrl, event, null), true);
  assert.equal(tracker.total(31 * 60_000), 1);
  assert.equal(await postAcpEvent(harness.baseUrl, { ...event, accountId: "acc-beta" }, null), false);
  assert.equal(tracker.sessionAccountIdOf(event.sessionId, 31 * 60_000), event.accountId);
  assert.ok(tracker.completeSession(event.sessionId, 31 * 60_000));
  assert.equal(await postAcpEvent(harness.baseUrl, event, null), false);
  assert.equal(tracker.total(31 * 60_000), 0);
  assert.equal(tracker.sessionSnapshot(31 * 60_000).size, 0);
});

test("a repeated turn_start renews only the owner's turn after a lost turn_end", () => {
  const tracker = new ConcurrencyTracker();
  const minute = 60_000;
  const key = "acp-turn:tab";
  tracker.beginSession("tab", "alpha", 0);
  tracker.begin(key, "alpha", 0, { kind: "acp", pid: process.pid });
  assert.ok(tracker.touchSession("tab", "alpha", 29 * minute));
  tracker.begin(key, "alpha", 29 * minute, { kind: "acp" });
  assert.equal(tracker.total(31 * minute), 1);
  assert.equal(tracker.accountIdOf(key, 31 * minute), "alpha");
  assert.ok(tracker.touchSession("tab", "alpha", 50 * minute));
  assert.equal(tracker.begin(key, "beta", 50 * minute, { kind: "acp" }), false);
  assert.equal(tracker.accountIdOf(key, 58 * minute), "alpha");
  assert.equal(tracker.total(60 * minute), 0);
  assert.equal(tracker.sessionAccountIdOf("tab", 60 * minute), "alpha");
});

test("repeated turn_start replaces a supplied PID and keeps it when omitted", async () => {
  const tracker = new ConcurrencyTracker();
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  const closed = once(child, "close");
  const key = "acp-turn:pid";
  tracker.begin(key, "alpha", 0, { pid: process.pid });
  tracker.begin(key, "alpha", 1, { pid: child.pid });
  tracker.begin(key, "alpha", 2);
  child.stdin.end();
  await closed;
  assert.ok(child.pid);
  assert.equal(tracker.total(3), 0);
});
