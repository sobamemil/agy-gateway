import assert from "node:assert/strict";
import { test } from "node:test";
import { computeConversationLookupKeys } from "../core/sticky.js";
import { SessionBridge } from "../server/session-bridge.js";
import { successStreamEvents } from "./fakes.js";
import { createTestHarness, type TestHarness } from "./server-harness.js";

const SYSTEM = { role: "system", content: "Be concise." };
const TURN1 = [SYSTEM, { role: "user", content: "First question" }];
const TURN2 = [...TURN1, { role: "assistant", content: "First answer" }, { role: "user", content: "Second question" }];
const TURN3 = [...TURN2, { role: "assistant", content: "Second answer" }, { role: "user", content: "Third question" }];
const TURN3_KEYS = computeConversationLookupKeys("gemini-4-neon", "high", TURN3);
const MINUTE_MS = 60_000;
const SESSION_BRIDGE_DEFAULT_TTL_MS = 30 * MINUTE_MS;

const BASE_ENTRY = {
  accountId: "acc-alpha",
  conversationId: "conv-1",
  model: "gemini-4-neon",
  effort: "high" as const,
  messageCount: 3,
  prefixRootHash: "root",
  fullPrefixHash: "prefix-1",
};

function eventsForConversation(conversationId: string, text: string): Record<string, unknown>[] {
  const events = successStreamEvents([text]);
  events[0] = { ...events[0], conversation_id: conversationId };
  return events;
}

async function runWithRunHook(
  harness: TestHarness,
  beforeRun: () => void,
  request: () => Promise<void>,
): Promise<void> {
  const ctx = harness.gateway.context;
  const original = ctx.runner.runPrintStream;
  ctx.runner.runPrintStream = async (account, options) => {
    beforeRun();
    return original.call(ctx.runner, account, options);
  };
  try {
    await request();
  } finally {
    ctx.runner.runPrintStream = original;
  }
}

test("TTL: SessionBridge enforces original lastUsedAt for acquire, lock validity, and publication without intervening lookup", () => {
  const bridge = new SessionBridge({ ttlMs: 1_000 });
  bridge.record("k", BASE_ENTRY, 100);
  const firstEntry = bridge.lookup(["k"], 100);
  assert.notEqual(firstEntry, null);
  assert.equal(bridge.tryAcquireSticky(["k"], firstEntry!, 1_101, 1_000), null);
  assert.equal(bridge.isConversationInFlight("conv-1"), false);

  const refreshed = bridge.lookup(["k"], 900);
  assert.notEqual(refreshed, null);
  assert.equal(
    bridge.tryAcquireSticky(["k"], firstEntry!, 1_101, 1_000),
    null,
    "stale candidate lastUsedAt must reject acquisition even when the stored entry was refreshed",
  );

  const lock = bridge.tryAcquireSticky(["k"], refreshed!, 1_900, 1_000);
  assert.notEqual(lock, null);
  assert.equal(lock!.lastUsedAt, 900);
  assert.equal(lock!.ttlMs, 1_000);
  assert.equal(bridge.isLockValid(lock!, 1_899), true);
  assert.equal(bridge.isLockValid(lock!, 1_900), true, "existing > expiry convention keeps boundary healthy");
  assert.equal(bridge.isLockValid(lock!, 1_901), false);
  assert.equal(
    bridge.isLockValid(lock!, 1_901, 5_000),
    false,
    "lengthened publication override must not push past captured TTL",
  );

  assert.equal(
    bridge.recordWithLock(
      lock!,
      "k-stale",
      { ...BASE_ENTRY, messageCount: 4, fullPrefixHash: "stale", lastUsedAt: 1_901 },
      1_901,
      1_000,
    ),
    false,
  );
  assert.equal(
    bridge.recordWithLock(
      lock!,
      "k-stale",
      { ...BASE_ENTRY, messageCount: 4, fullPrefixHash: "stale", lastUsedAt: 1_901 },
      1_901,
      5_000,
    ),
    false,
    "captured TTL caps publication override against stale revival",
  );
  assert.equal(
    bridge.recordWithLock(
      lock!,
      "k-new",
      { ...BASE_ENTRY, messageCount: 4, fullPrefixHash: "new", lastUsedAt: 1_900 },
      1_900,
      1_000,
    ),
    true,
    "healthy boundary publication succeeds",
  );
  assert.equal(bridge.lookup(["k-stale"], 1_900), null);
  assert.equal(bridge.lookup(["k-new"], 1_900)?.messageCount, 4);

  const overrideBridge = new SessionBridge({ ttlMs: 60_000 });
  overrideBridge.record("ok", BASE_ENTRY, 100);
  const overrideEntry = overrideBridge.lookup(["ok"], 100);
  assert.notEqual(overrideEntry, null);
  const overrideLock = overrideBridge.tryAcquireSticky(["ok"], overrideEntry!, 100, 5_000);
  assert.notEqual(overrideLock, null);
  assert.equal(
    overrideBridge.recordWithLock(
      overrideLock!,
      "ok-stale",
      { ...BASE_ENTRY, messageCount: 4, fullPrefixHash: "stale", lastUsedAt: 1_201 },
      1_201,
      1_000,
    ),
    false,
    "publication override must be enforced against original lastUsedAt",
  );
  assert.equal(
    overrideBridge.recordWithLock(
      overrideLock!,
      "ok-new",
      { ...BASE_ENTRY, messageCount: 4, fullPrefixHash: "new", lastUsedAt: 1_201 },
      1_201,
      5_000,
    ),
    true,
  );
});

test("TTL E2E: stale sticky completion with same conversation ID is not revived without intervening lookup", async () => {
  let nowMs = Date.now();
  const harness = await createTestHarness({ clock: () => nowMs });
  try {
    harness.configure({ alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } } });
    const turn1 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(turn1.status, 200);
    const t0 = nowMs;
    const ctx = harness.gateway.context;

    harness.configure({ alpha: { autoAuth: true, print: { events: successStreamEvents(["Second answer"]) } } });
    let turn2Status = 0;
    await runWithRunHook(
      harness,
      () => {
        nowMs = t0 + SESSION_BRIDGE_DEFAULT_TTL_MS + 1;
      },
      async () => {
        const turn2 = await harness.http("/v1/chat/completions", {
          method: "POST",
          body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
        });
        turn2Status = turn2.status;
      },
    );
    assert.equal(turn2Status, 200);
    assert.equal(ctx.sessions.isConversationInFlight("conv-fake"), false, "stale lock must be released");
    assert.equal(ctx.sessions.getStats().size, 0, "stale same-ID completion must not republish");
    assert.equal(ctx.sessions.lookup(TURN3_KEYS, nowMs), null);

    harness.configure({ alpha: { autoAuth: true, print: { events: successStreamEvents(["Third answer"]) } } });
    const turn3 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN3 },
    });
    assert.equal(turn3.status, 200);
    const calls = harness.printCalls();
    assert.equal(calls[calls.length - 1].args.includes("--conversation"), false, "stale turn must not be reused");
  } finally {
    await harness.close();
  }
});

test("TTL E2E: stale sticky completion with changed conversation ID is not revived without intervening lookup", async () => {
  let nowMs = Date.now();
  const harness = await createTestHarness({ clock: () => nowMs });
  try {
    harness.configure({ alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } } });
    const turn1 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(turn1.status, 200);
    const t0 = nowMs;
    const ctx = harness.gateway.context;

    harness.configure({
      alpha: { autoAuth: true, print: { events: eventsForConversation("conv-new", "Second answer") } },
    });
    let turn2Status = 0;
    await runWithRunHook(
      harness,
      () => {
        nowMs = t0 + SESSION_BRIDGE_DEFAULT_TTL_MS + 1;
      },
      async () => {
        const turn2 = await harness.http("/v1/chat/completions", {
          method: "POST",
          body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
        });
        turn2Status = turn2.status;
      },
    );
    assert.equal(turn2Status, 200);
    assert.equal(ctx.sessions.isConversationInFlight("conv-fake"), false, "stale lock must be released");
    assert.equal(ctx.sessions.getStats().size, 0, "stale changed-ID completion must not republish");
    assert.equal(ctx.sessions.lookup(TURN3_KEYS, nowMs), null);
  } finally {
    await harness.close();
  }
});

test("TTL E2E: healthy completion at exact TTL boundary is allowed for same and changed conversation IDs", async () => {
  for (const changedConversation of [false, true]) {
    let nowMs = Date.now();
    const harness = await createTestHarness({ clock: () => nowMs });
    try {
      const patched = await harness.http("/api/settings", {
        method: "PATCH",
        body: { stickyCacheTtlMin: 5 },
      });
      assert.equal(patched.status, 200);
      harness.configure({ alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } } });
      const turn1 = await harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
      });
      assert.equal(turn1.status, 200);
      const t0 = nowMs;
      const ctx = harness.gateway.context;

      harness.configure({
        alpha: {
          autoAuth: true,
          print: {
            events: changedConversation
              ? eventsForConversation("conv-new", "Second answer")
              : successStreamEvents(["Second answer"]),
          },
        },
      });
      let turn2Status = 0;
      await runWithRunHook(
        harness,
        () => {
          nowMs = t0 + 5 * MINUTE_MS;
        },
        async () => {
          const turn2 = await harness.http("/v1/chat/completions", {
            method: "POST",
            body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
          });
          turn2Status = turn2.status;
        },
      );
      assert.equal(turn2Status, 200);
      assert.equal(ctx.sessions.isConversationInFlight("conv-fake"), false);
      assert.equal(ctx.sessions.getStats().size, 1, "healthy boundary completion must publish");
      const entry = ctx.sessions.lookup(TURN3_KEYS, nowMs);
      assert.notEqual(entry, null);
      assert.equal(entry!.conversationId, changedConversation ? "conv-new" : "conv-fake");
      assert.equal(entry!.messageCount, TURN2.length + 1);
      assert.equal(entry!.lastUsedAt, nowMs);
    } finally {
      await harness.close();
    }
  }
});

test("TTL E2E: effective TTL override changes during run are enforced at publication", async () => {
  for (const direction of ["lowered", "lengthened"] as const) {
    let nowMs = Date.now();
    const harness = await createTestHarness({ clock: () => nowMs });
    try {
      const initialTtlMin = direction === "lowered" ? 30 : 5;
      const patched = await harness.http("/api/settings", {
        method: "PATCH",
        body: { stickyCacheTtlMin: initialTtlMin },
      });
      assert.equal(patched.status, 200);
      harness.configure({ alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } } });
      const turn1 = await harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
      });
      assert.equal(turn1.status, 200);
      const t0 = nowMs;
      const ctx = harness.gateway.context;

      harness.configure({ alpha: { autoAuth: true, print: { events: successStreamEvents(["Second answer"]) } } });
      let turn2Status = 0;
      await runWithRunHook(
        harness,
        () => {
          nowMs = t0 + 5 * MINUTE_MS + 1;
          const current = ctx.store.getSettings();
          ctx.store.saveSettings({ ...current, stickyCacheTtlMin: direction === "lowered" ? 5 : 60 });
        },
        async () => {
          const turn2 = await harness.http("/v1/chat/completions", {
            method: "POST",
            body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
          });
          turn2Status = turn2.status;
        },
      );
      assert.equal(turn2Status, 200);
      assert.equal(ctx.sessions.isConversationInFlight("conv-fake"), false);
      assert.equal(
        ctx.sessions.getStats().size,
        0,
        `${direction} publication override must reject stale completion`,
      );
      assert.equal(ctx.sessions.lookup(TURN3_KEYS, nowMs), null);
    } finally {
      await harness.close();
    }
  }
});
