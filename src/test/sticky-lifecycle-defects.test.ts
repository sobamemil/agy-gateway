import assert from "node:assert/strict";
import { test } from "node:test";
import { computeConversationLookupKeys } from "../core/sticky.js";
import { resolveStickyCandidate } from "../server/chat-sticky.js";
import { successStreamEvents } from "./fakes.js";
import { createTestHarness } from "./server-harness.js";

const SYSTEM = { role: "system", content: "Be concise." };
const TURN1 = [SYSTEM, { role: "user", content: "First question" }];
const TURN2 = [...TURN1, { role: "assistant", content: "First answer" }, { role: "user", content: "Second question" }];

function sleepMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

async function waitUntil(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await sleepMs(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("D1: sticky lock remains held through record publication and invalidates on divergence", async () => {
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

    const sessions = harness.gateway.context.sessions;
    const originalRecord = sessions.record.bind(sessions);
    let inFlightDuringRecord: boolean | null = null;
    sessions.record = (nextKeys, entry, nowMs) => {
      if (entry.messageCount === TURN2.length + 1) {
        inFlightDuringRecord = sessions.isConversationInFlight(entry.conversationId);
      }
      originalRecord(nextKeys, entry, nowMs);
    };
    try {
      harness.configure({
        alpha: { autoAuth: true, print: { events: successStreamEvents(["Second answer"]) } },
      });
      const turn2 = await harness.http("/v1/chat/completions", {
        method: "POST",
        body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
      });
      assert.equal(turn2.status, 200);
      assert.equal(inFlightDuringRecord, true, "conversation lock must stay held during sticky publication");
      assert.equal(sessions.isConversationInFlight("conv-fake"), false, "lock releases after publication");
    } finally {
      sessions.record = originalRecord;
    }

    const turn3 = [...TURN2, { role: "assistant", content: "Second answer" }, { role: "user", content: "Third" }];
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [
            { event: "init", conversation_id: "conv-fake" },
            { event: "step_update", step_update: { step_type: "agent_response", text_delta: "Streamed" } },
            { event: "result", result: { status: "SUCCESS", response: "Different final" } },
          ],
        },
      },
    });
    const diverged = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: turn3 },
    });
    assert.equal(diverged.status, 200);
    assert.equal(sessions.isConversationInFlight("conv-fake"), false);
    const turn3Keys = computeConversationLookupKeys("gemini-4-neon", "high", turn3);
    assert.equal(sessions.lookup(turn3Keys, Date.now()), null, "divergent sticky turn must invalidate old entry");
    assert.equal(sessions.getStats().size, 0, "divergent sticky attempt must leave no stale entries");
  } finally {
    await harness.close();
  }
});

test("D1: sticky conversation is invalidated on cancellation and uncertain partial failure", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
    });
    assert.equal(
      (
        await harness.http("/v1/chat/completions", {
          method: "POST",
          body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
        })
      ).status,
      200,
    );

    harness.configure({
      alpha: { autoAuth: true, print: { hang: true } },
    });
    const controller = new AbortController();
    const pending = fetch(`${harness.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 }),
      signal: controller.signal,
    }).catch(() => null);
    await waitUntil(() => harness.printCalls().length >= 2, 2000, "hanging sticky print call");
    controller.abort();
    await pending;
    await waitUntil(() => !harness.gateway.context.sessions.isConversationInFlight("conv-fake"), 2500, "lock release");
    const keys = computeConversationLookupKeys("gemini-4-neon", "high", TURN2);
    assert.equal(harness.gateway.context.sessions.lookup(keys, Date.now()), null, "cancelled sticky turn must invalidate");

    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
    });
    assert.equal(
      (
        await harness.http("/v1/chat/completions", {
          method: "POST",
          body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
        })
      ).status,
      200,
    );
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [
            { event: "init", conversation_id: "conv-fake" },
            { event: "step_update", step_update: { step_type: "agent_response", text_delta: "partial" } },
          ],
          stderr: "HTTP 503 service unavailable\n",
          exitCode: 1,
        },
      },
      beta: { autoAuth: true, print: { events: successStreamEvents(["beta fresh"]) } },
    });
    const recovered = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN2 },
    });
    assert.equal(recovered.status, 200);
    assert.equal(harness.gateway.context.sessions.lookup(keys, Date.now()), null, "partial failure must invalidate");
    assert.equal(harness.gateway.context.sessions.isConversationInFlight("conv-fake"), false);
  } finally {
    await harness.close();
  }
});

test("D1: stale sticky candidate is rejected and concurrent account invalidation blocks republication", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
    });
    assert.equal(
      (
        await harness.http("/v1/chat/completions", {
          method: "POST",
          body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
        })
      ).status,
      200,
    );
    const sessions = harness.gateway.context.sessions;
    const settings = harness.gateway.context.store.getSettings();
    const draft = { agyModel: "gemini-4-neon", effort: "high" as const, messages: TURN2 };
    const candidate = resolveStickyCandidate(sessions, settings, draft, Date.now());
    assert.notEqual(candidate, null);
    assert.equal("keys" in (candidate ?? {}), true, "sticky candidate must carry lookup keys for re-validation");
    sessions.record(
      ["newer-key"],
      {
        accountId: "acc-alpha",
        conversationId: candidate!.entry.conversationId,
        model: "gemini-4-neon",
        effort: "high",
        messageCount: TURN2.length + 1,
        prefixRootHash: candidate!.entry.prefixRootHash,
        fullPrefixHash: "advanced-hash",
      },
      Date.now(),
    );
    assert.equal(
      sessions.tryAcquireSticky(candidate!.keys, candidate!.entry, Date.now()),
      null,
      "stale candidate must be rejected after entry advances",
    );

    const turn1Key = computeConversationLookupKeys("gemini-4-neon", "high", TURN2)[0];
    sessions.record(
      [turn1Key],
      {
        accountId: "acc-alpha",
        conversationId: "conv-live",
        model: "gemini-4-neon",
        effort: "high",
        messageCount: candidate!.entry.messageCount,
        prefixRootHash: candidate!.entry.prefixRootHash,
        fullPrefixHash: candidate!.entry.fullPrefixHash,
      },
      Date.now(),
    );
    const freshCandidate = resolveStickyCandidate(sessions, settings, draft, Date.now());
    assert.notEqual(freshCandidate, null);
    const lock = sessions.tryAcquireSticky(freshCandidate!.keys, freshCandidate!.entry, Date.now());
    assert.notEqual(lock, null);
    sessions.invalidateAccount("acc-alpha");
    assert.equal(
      sessions.recordWithLock(
        lock!,
        ["republish-key"],
        {
          accountId: "acc-alpha",
          conversationId: "conv-live",
          model: "gemini-4-neon",
          effort: "high",
          messageCount: TURN2.length + 1,
          prefixRootHash: freshCandidate!.entry.prefixRootHash,
          fullPrefixHash: "should-not-publish",
        },
        Date.now(),
      ),
      false,
      "invalidated in-flight lock must reject republication",
    );
    sessions.releaseConversation(lock!.conversationId);
    assert.equal(sessions.lookup(["republish-key"], Date.now()), null);
  } finally {
    await harness.close();
  }
});
