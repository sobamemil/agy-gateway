import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeConversationLookupKeys,
  computeNextThreadKey,
  extractDeltaPrompt,
  extractDeltaMessages,
  normalizeExplicitSessionKey,
} from "../core/sticky.js";
import { SessionBridge } from "../server/session-bridge.js";
import { successStreamEvents } from "./fakes.js";
import { argValue, latestLog, lastPrintCall, type Completion } from "./chat-helpers.js";
import { createTestHarness } from "./server-harness.js";

const SYSTEM = { role: "system", content: "Be concise." };
const TURN1 = [SYSTEM, { role: "user", content: "First question" }];
const TURN2 = [...TURN1, { role: "assistant", content: "First answer" }, { role: "user", content: "Second question" }];
const TURN3 = [...TURN2, { role: "assistant", content: "First answer" }, { role: "user", content: "Third question" }];

test("sticky prefix hash matches across 3 turns and delta extraction keeps only new trailing user text", () => {
  const nextKey1 = computeNextThreadKey("gemini-4-neon", "high", TURN1, "First answer");
  const keys2 = computeConversationLookupKeys("gemini-4-neon", "high", TURN2);
  assert.deepEqual(keys2, [nextKey1]);
  assert.deepEqual(extractDeltaMessages(TURN2, TURN1.length + 1).map((message) => message.content), ["Second question"]);
  assert.deepEqual(extractDeltaPrompt(TURN2, TURN1.length + 1), { ok: true, value: "Second question" });

  const nextKey2 = computeNextThreadKey("gemini-4-neon", "high", TURN2, "First answer");
  const keys3 = computeConversationLookupKeys("gemini-4-neon", "high", TURN3);
  assert.deepEqual(keys3, [nextKey2]);
  assert.deepEqual(extractDeltaPrompt(TURN3, TURN2.length + 1), { ok: true, value: "Third question" });

  // A different model, effort, or history never collides.
  assert.equal(computeConversationLookupKeys("gemini-4-carbon", "high", TURN2)[0] === nextKey1, false);
  assert.equal(computeConversationLookupKeys("gemini-4-neon", "low", TURN2)[0] === nextKey1, false);
  assert.equal(
    computeConversationLookupKeys("gemini-4-neon", "high", [
      ...TURN1,
      { role: "assistant", content: "Different answer" },
      { role: "user", content: "Second question" },
    ])[0] === nextKey1,
    false,
  );
  // A lone user message has no prefix key; a system+user turn only hashes the system prefix,
  // which never equals a recorded assistant-terminated thread key.
  assert.deepEqual(computeConversationLookupKeys("gemini-4-neon", null, [{ role: "user", content: "solo" }]), []);
  const firstTurnKeys = computeConversationLookupKeys("gemini-4-neon", null, TURN1);
  assert.equal(firstTurnKeys.length, 1);
  assert.equal(firstTurnKeys[0] === computeNextThreadKey("gemini-4-neon", null, TURN1, "First answer"), false);
  assert.deepEqual(extractDeltaPrompt(TURN1, TURN1.length), { ok: false, error: "No new messages after the matched conversation prefix." });
});

test("explicit session keys hash deterministically and join lookup keys", () => {
  const explicit = normalizeExplicitSessionKey("  session-abc  ");
  assert.notEqual(explicit, null);
  assert.equal(normalizeExplicitSessionKey("session-abc"), explicit);
  assert.equal(normalizeExplicitSessionKey("session-other") === explicit, false);
  assert.equal(normalizeExplicitSessionKey("   "), null);
  const keys = computeConversationLookupKeys("gemini-4-neon", null, TURN2, explicit);
  assert.equal(keys.length, 2);
  assert.equal(keys[1], explicit);
  const nextKey = computeNextThreadKey("gemini-4-neon", null, TURN1, "First answer");
  assert.equal(keys[0], nextKey);
});

test("SessionBridge enforces TTL expiry, LRU eviction, invalidation, and stats", () => {
  const bridge = new SessionBridge({ maxEntries: 2, ttlMs: 1_000 });
  const entry = { accountId: "acc-alpha", conversationId: "conv-1", model: "gemini-4-neon", effort: "high" as const, messageCount: 3 };
  bridge.record("key-a", entry, 100);
  bridge.record("key-b", { ...entry, conversationId: "conv-2" }, 100);
  assert.equal(bridge.lookup(["key-a"], 200)?.conversationId, "conv-1");
  bridge.record("key-c", { ...entry, conversationId: "conv-3" }, 300);
  assert.equal(bridge.lookup(["key-b"], 310), null, "least recently used entry is evicted");
  assert.equal(bridge.lookup(["key-a"], 320)?.conversationId, "conv-1");
  assert.equal(bridge.lookup(["key-c"], 330)?.conversationId, "conv-3");
  assert.equal(bridge.lookup(["key-a"], 1_500), null, "TTL expiry drops idle entries");
  assert.equal(bridge.getStats().evictions, 1);
  assert.equal(bridge.getStats().hits >= 2, true);
  assert.equal(bridge.getStats().misses >= 2, true);
  assert.equal(bridge.getStats().expirations >= 1, true);

  bridge.record(["conv-key-1", "conv-key-2"], { ...entry, accountId: "acc-alpha", conversationId: "conv-9" }, 1_600);
  assert.equal(bridge.invalidateConversation("conv-9"), 2);
  assert.equal(bridge.lookup(["conv-key-1"], 1_610), null);
  bridge.record("acc-key", { ...entry, accountId: "acc-beta", conversationId: "conv-10" }, 1_620);
  assert.equal(bridge.invalidateAccount("acc-beta"), 1);
  assert.equal(bridge.lookup(["acc-key"], 1_630), null);

  bridge.record("ttl-override", entry, 2_000);
  assert.equal(bridge.lookup(["ttl-override"], 2_500, 100), null, "per-call TTL override expires entries");
});

test("E2E sticky: 3-turn conversation reuses pinned account with --conversation and delta prompt", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
      beta: { autoAuth: true, print: { events: successStreamEvents(["WRONG ACCOUNT"]) } },
    });
    const turn1 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(turn1.status, 200);
    assert.equal((turn1.body as Completion).choices[0].message.content, "First answer");
    const firstCall = lastPrintCall(harness);
    assert.equal(firstCall.args.includes("--conversation"), false);
    assert.equal(argValue(firstCall.args, "-p"), "[System]\nBe concise.\n\n[User]\nFirst question");
    assert.equal((await latestLog(harness)).cacheReused, false);

    const turn2 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
    });
    assert.equal(turn2.status, 200);
    const secondCall = lastPrintCall(harness);
    assert.equal(secondCall.home, "alpha");
    assert.equal(argValue(secondCall.args, "--conversation"), "conv-fake");
    assert.equal(argValue(secondCall.args, "-p"), "Second question");
    assert.equal(secondCall.args.includes("--mode"), true);
    assert.equal(argValue(secondCall.args, "--mode"), "plan");
    const log2 = await latestLog(harness);
    assert.equal(log2.accountAlias, "alpha");
    assert.equal(log2.cacheReused, true);
    assert.equal(log2.failoverAttempts, 0);

    const turn3 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN3 },
    });
    assert.equal(turn3.status, 200);
    const thirdCall = lastPrintCall(harness);
    assert.equal(argValue(thirdCall.args, "--conversation"), "conv-fake");
    assert.equal(argValue(thirdCall.args, "-p"), "Third question");

    const overview = await harness.http("/api/overview");
    const today = (overview.body as {
      requestsToday: { requests: number; stickyReuseCount: number; totalCacheReadTokens: number; cacheHitRatePct: number };
    }).requestsToday;
    assert.equal(today.requests, 3);
    assert.equal(today.stickyReuseCount, 2);
    assert.equal(today.cacheHitRatePct, 66.67);
    assert.equal(today.totalCacheReadTokens, 90);
  } finally {
    await harness.close();
  }
});

test("E2E sticky: pre-output --conversation failure invalidates entry and retries fresh full history", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
    });
    const turn1 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(turn1.status, 200);
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          failOnConversation: true,
          conversationFailStderr: "conversation not found\n",
          events: successStreamEvents(["Fresh full answer"]),
        },
      },
    });
    const turn2 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
    });
    assert.equal(turn2.status, 200);
    const body = turn2.body as Completion;
    assert.equal(body.choices[0].message.content, "Fresh full answer");
    const calls = harness.printCalls();
    assert.equal(calls.length, 3);
    const failed = calls[1];
    const retried = calls[2];
    assert.equal(argValue(failed.args, "--conversation"), "conv-fake");
    assert.equal(failed.args.includes("--conversation"), true);
    assert.equal(retried.args.includes("--conversation"), false);
    assert.equal(retried.home, "alpha");
    assert.equal(
      argValue(retried.args, "-p"),
      "[System]\nBe concise.\n\n[User]\nFirst question\n\n[Assistant]\nFirst answer\n\n[User]\nSecond question",
    );
    const log = await latestLog(harness);
    assert.equal(log.status, "success");
    assert.equal(log.accountAlias, "alpha");
    assert.equal(log.failoverAttempts, 0);
    assert.equal(log.cacheReused, false);
    const keys = computeConversationLookupKeys("gemini-4-neon", "high", TURN2);
    assert.equal(harness.gateway.context.sessions.lookup(keys, Date.now()), null);
  } finally {
    await harness.close();
  }
});

test("E2E sticky: body.user and reused x-session-id never bridge threads with a different opening turn", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
    });
    const threadB = [
      { role: "system", content: "You are a different assistant." },
      { role: "user", content: "Thread B first" },
      { role: "assistant", content: "Thread B prior answer" },
      { role: "user", content: "Thread B second" },
    ];
    const threadBPrompt =
      "[System]\nYou are a different assistant.\n\n[User]\nThread B first\n\n[Assistant]\nThread B prior answer\n\n[User]\nThread B second";

    const turn1 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1, user: "same-end-user" },
    });
    assert.equal(turn1.status, 200);
    const bodyUserThreadB = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: threadB, user: "same-end-user" },
    });
    assert.equal(bodyUserThreadB.status, 200);
    const bodyUserCall = lastPrintCall(harness);
    assert.equal(bodyUserCall.args.includes("--conversation"), false, "body.user must not bridge threads");
    assert.equal(argValue(bodyUserCall.args, "-p"), threadBPrompt);
    assert.equal((await latestLog(harness)).cacheReused, false);

    const headerTurn1 = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "shared-thread" },
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(headerTurn1.status, 200);
    const headerThreadB = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "shared-thread" },
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: threadB },
    });
    assert.equal(headerThreadB.status, 200);
    const headerBCall = lastPrintCall(harness);
    assert.equal(headerBCall.args.includes("--conversation"), false, "reused header must reject a different opening turn");
    assert.equal(argValue(headerBCall.args, "-p"), threadBPrompt);
    assert.equal((await latestLog(harness)).cacheReused, false);

    const sameSystemThreadC = [
      SYSTEM,
      { role: "user", content: "Different opening question" },
      { role: "assistant", content: "Thread C prior answer" },
      { role: "user", content: "Thread C second" },
    ];
    const threadC = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "shared-thread" },
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: sameSystemThreadC },
    });
    assert.equal(threadC.status, 200);
    const threadCCall = lastPrintCall(harness);
    assert.equal(threadCCall.args.includes("--conversation"), false);
    assert.equal(
      argValue(threadCCall.args, "-p"),
      "[System]\nBe concise.\n\n[User]\nDifferent opening question\n\n[Assistant]\nThread C prior answer\n\n[User]\nThread C second",
    );
    assert.equal((await latestLog(harness)).cacheReused, false);
  } finally {
    await harness.close();
  }
});

test("E2E sticky: x-session-id pins multi-turn reuse and stickyCacheEnabled=false disables it", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
    });
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "thread-123" },
      body: { model: "gemini-4-neon", messages: TURN1 },
    });
    assert.equal(first.status, 200);
    const second = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "prompt_cache_key": "thread-123" },
      body: { model: "gemini-4-neon", messages: TURN2 },
    });
    assert.equal(second.status, 200);
    const cachedCall = lastPrintCall(harness);
    assert.equal(argValue(cachedCall.args, "--conversation"), "conv-fake");
    assert.equal(argValue(cachedCall.args, "-p"), "Second question");
    assert.equal((await latestLog(harness)).cacheReused, true);

    const disabled = await harness.http("/api/settings", {
      method: "PATCH",
      body: { stickyCacheEnabled: false },
    });
    assert.equal(disabled.status, 200);
    const third = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "thread-123" },
      body: { model: "gemini-4-neon", messages: TURN3 },
    });
    assert.equal(third.status, 200);
    const freshCall = lastPrintCall(harness);
    assert.equal(freshCall.args.includes("--conversation"), false);
    assert.equal((await latestLog(harness)).cacheReused, false);
  } finally {
    await harness.close();
  }
});
