import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionBridge } from "../server/session-bridge.js";
import { successStreamEvents } from "./fakes.js";
import { argValue, lastPrintCall, latestLog, type Completion } from "./chat-helpers.js";
import { createTestHarness } from "./server-harness.js";

const SYSTEM = { role: "system", content: "Be concise." };
const TURN1 = [SYSTEM, { role: "user", content: "First question" }];
const TURN2 = [...TURN1, { role: "assistant", content: "First answer" }, { role: "user", content: "Second question" }];

test("B1: mismatched assistant reply with explicit session header never reuses the sticky conversation", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
    });
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "edit-thread" },
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(first.status, 200);
    const editedTurn2 = [
      SYSTEM,
      { role: "user", content: "First question" },
      { role: "assistant", content: "Edited answer" },
      { role: "user", content: "Second question" },
    ];
    const second = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "edit-thread" },
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: editedTurn2 },
    });
    assert.equal(second.status, 200);
    const call = lastPrintCall(harness);
    assert.equal(call.args.includes("--conversation"), false, "edited assistant reply must not reuse conv");
    assert.equal(
      argValue(call.args, "-p"),
      "[System]\nBe concise.\n\n[User]\nFirst question\n\n[Assistant]\nEdited answer\n\n[User]\nSecond question",
    );
    assert.equal((await latestLog(harness)).cacheReused, false);
  } finally {
    await harness.close();
  }
});

test("B2: SessionBridge evicts older keys for the same conversation when recording the next turn", () => {
  const bridge = new SessionBridge();
  const base = {
    accountId: "acc-alpha",
    conversationId: "conv-1",
    model: "gemini-4-neon",
    effort: "high" as const,
    messageCount: 3,
    prefixRootHash: "root",
    fullPrefixHash: "prefix-1",
  };
  bridge.record("turn-1-key", base, 100);
  assert.equal(bridge.lookup(["turn-1-key"], 200)?.conversationId, "conv-1");
  bridge.record(["turn-2-key", "explicit"], { ...base, messageCount: 5, fullPrefixHash: "prefix-2" }, 300);
  assert.equal(bridge.lookup(["turn-1-key"], 350), null, "old turn key must be evicted");
  assert.equal(bridge.lookup(["turn-2-key"], 360)?.conversationId, "conv-1");
  assert.equal(bridge.lookup(["explicit"], 370)?.fullPrefixHash, "prefix-2");
  assert.equal(bridge.tryAcquireConversation("conv-1"), true);
  assert.equal(bridge.tryAcquireConversation("conv-1"), false);
  assert.equal(bridge.isConversationInFlight("conv-1"), true);
  bridge.releaseConversation("conv-1");
  assert.equal(bridge.isConversationInFlight("conv-1"), false);
});

test("B2 E2E: concurrent requests skip a live in-flight sticky conversation instead of double-using it", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
    });
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(first.status, 200);
    harness.configure({
      alpha: {
        autoAuth: true,
        print: { delayMs: 150, events: successStreamEvents(["Second answer"]) },
      },
    });
    const [left, right] = await Promise.all([
      harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
      }),
      harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
      }),
    ]);
    assert.equal(left.status, 200);
    assert.equal(right.status, 200);
    const turn2Calls = harness.printCalls().slice(1);
    assert.equal(turn2Calls.length, 2);
    const reused = turn2Calls.filter((call) => call.args.includes("--conversation"));
    const fresh = turn2Calls.filter((call) => !call.args.includes("--conversation"));
    assert.equal(reused.length, 1, "exactly one request may hold the live conversation");
    assert.equal(fresh.length, 1, "the concurrent second request starts fresh");
    assert.equal(argValue(reused[0].args, "-p"), "Second question");
    assert.equal(
      argValue(fresh[0].args, "-p"),
      "[System]\nBe concise.\n\n[User]\nFirst question\n\n[Assistant]\nFirst answer\n\n[User]\nSecond question",
    );
  } finally {
    await harness.close();
  }
});

test("B2 E2E: branching from Turn N after advancing to Turn N+1 does not resume the advanced conversation", async () => {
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
      alpha: { autoAuth: true, print: { events: successStreamEvents(["Second answer"]) } },
    });
    const turn2 = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
    });
    assert.equal(turn2.status, 200);
    assert.equal(argValue(lastPrintCall(harness).args, "--conversation"), "conv-fake");
    const branch = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
    });
    assert.equal(branch.status, 200);
    assert.equal((branch.body as Completion).choices[0].message.content, "Second answer");
    const branchCall = lastPrintCall(harness);
    assert.equal(branchCall.args.includes("--conversation"), false, "stale Turn 1 key was evicted");
    assert.equal(
      argValue(branchCall.args, "-p"),
      "[System]\nBe concise.\n\n[User]\nFirst question\n\n[Assistant]\nFirst answer\n\n[User]\nSecond question",
    );
    assert.equal((await latestLog(harness)).cacheReused, false);
  } finally {
    await harness.close();
  }
});
