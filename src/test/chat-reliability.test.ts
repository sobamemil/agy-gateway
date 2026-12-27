import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import { test } from "node:test";
import { computeConversationLookupKeys, normalizeExplicitSessionKey } from "../core/sticky.js";
import { runWithFailover, type ChatDraft } from "../server/chat-executor.js";
import { readJsonBody } from "../server/http-util.js";
import { handleOpenAiRequest } from "../server/openai-routes.js";
import { argValue, lastPrintCall, latestLog, type Completion } from "./chat-helpers.js";
import { successStreamEvents } from "./fakes.js";
import { createTestHarness, seedAccount, type TestHarness } from "./server-harness.js";

const STICKY_SYSTEM = { role: "system", content: "Be concise." };
const STICKY_TURN1 = [STICKY_SYSTEM, { role: "user", content: "First question" }];
const STICKY_TURN2 = [...STICKY_TURN1, { role: "assistant", content: "First answer" }, { role: "user", content: "Second question" }];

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
    await delay(15);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function harnessPort(harness: TestHarness): number {
  return Number(new URL(harness.baseUrl).port);
}

async function activeRequests(harness: TestHarness): Promise<number> {
  const response = await harness.http("/api/overview");
  return (response.body as { activeRequests: number }).activeRequests;
}

test("chat mid-body client abort releases activeRequests without spawning agy or hanging close()", async () => {
  const harness = await createTestHarness();
  try {
    const port = harnessPort(harness);
    const socket = netConnect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => {
        socket.write(
          `POST /v1/chat/completions HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Content-Type: application/json\r\n` +
            `Content-Length: 200\r\n` +
            `Connection: keep-alive\r\n\r\n` +
            `{"model":"gemini-4-neon","messages":[`,
        );
        resolve();
      });
      socket.once("error", reject);
    });
    await delay(100);
    socket.destroy();
    await delay(150);
    assert.equal(harness.printCalls().length, 0);
    assert.equal(await activeRequests(harness), 0);
    const closed = await Promise.race([harness.close().then(() => true), delay(2500).then(() => false)]);
    assert.equal(closed, true, "gateway.close() must not hang after an aborted request body");
  } finally {
    await Promise.race([harness.close(), delay(2000)]);
  }
});

test("readJsonBody settles on incomplete close and detaches every listener", async () => {
  const emitter = new EventEmitter();
  Object.assign(emitter, { complete: false, aborted: false, destroyed: false });
  const pending = readJsonBody(emitter as unknown as IncomingMessage, 1024);
  emitter.emit("close");
  const result = await Promise.race([pending, delay(500).then(() => null)]);
  assert.notEqual(result, null, "readJsonBody must settle when the connection closes before end");
  assert.equal(result?.ok, false);
  for (const event of ["data", "end", "error", "aborted", "close"]) {
    assert.equal(emitter.listenerCount(event), 0, `${event} listener must be detached`);
  }
});

test("chat pre-listener disconnect never spawns agy when request and response are already closed", async () => {
  const harness = await createTestHarness();
  try {
    const callsBefore = harness.printCalls().length;
    const reqEmitter = new EventEmitter();
    const fakeReq = Object.assign(reqEmitter, {
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        host: `127.0.0.1:${harnessPort(harness)}`,
        "content-type": "application/json",
        "content-length": "64",
      },
      aborted: true,
      complete: false,
      destroyed: true,
    }) as unknown as IncomingMessage;
    const resEmitter = new EventEmitter();
    const fakeRes = Object.assign(resEmitter, {
      closed: true,
      destroyed: true,
      writableEnded: false,
      headersSent: false,
    }) as unknown as ServerResponse;
    const outcome = await Promise.race([
      handleOpenAiRequest(
        harness.gateway.context,
        fakeReq,
        fakeRes,
        new URL("http://127.0.0.1/v1/chat/completions"),
      ).then(() => "done"),
      delay(1000).then(() => "timeout"),
    ]);
    assert.equal(outcome, "done", "already-aborted request must settle immediately");
    assert.equal(harness.printCalls().length, callsBefore);
    assert.equal(harness.gateway.context.tracker.total(), 0);
  } finally {
    await harness.close();
  }
});

test("chat printTimeoutMs kills the child process, releases the lease, and returns a timeout error", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false, printTimeoutMs: 120 });
  try {
    seedAccount(harness, "alpha");
    harness.configure({
      alpha: {
        autoAuth: true,
        print: { events: successStreamEvents(["too late"]), delayMs: 300 },
      },
    });
    const startedAt = Date.now();
    const response = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Timeout please" }] },
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(response.status, 503);
    const body = response.body as { error: { message: string; code: string } };
    assert.match(body.error.message, /timed out/i);
    assert.equal(elapsedMs < 3000, true, `timeout response took ${elapsedMs}ms`);
    assert.equal(harness.gateway.context.tracker.total(), 0);
    assert.equal(await activeRequests(harness), 0);
    const account = await harness.http("/api/accounts/acc-alpha");
    assert.equal((account.body as { account: { activeConcurrency: number } }).account.activeConcurrency, 0);
    const call = harness.printCalls().at(-1);
    assert.notEqual(call, undefined);
    if (call !== undefined) {
      await waitFor(() => !processAlive(call.pid), 2000, `timed-out child pid ${call.pid} to exit`);
    }
    const log = await harness.http("/api/logs?limit=5");
    const logs = (log.body as { logs: { status: string; error: string | null }[] }).logs;
    assert.equal(logs[0].status, "error");
    assert.match(logs[0].error ?? "", /timed out/i);
  } finally {
    await harness.close();
  }
});

test("handlePreOutputFailure: non-sticky failure on Account B keeps Account A's healthy sticky entry", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["First answer"]) } },
      beta: { autoAuth: true, print: { events: [], exitCode: 1, stderr: "unexpected crash\n" } },
    });
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "shared-thread" },
      body: { model: "gemini-4-neon", messages: STICKY_TURN1 },
    });
    assert.equal(first.status, 200);

    harness.gateway.context.store.updateAccount("acc-alpha", {
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
    });
    const failed = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "shared-thread" },
      body: { model: "gemini-4-neon", messages: STICKY_TURN2 },
    });
    assert.equal(failed.status, 502);
    const calls = harness.printCalls();
    assert.equal(calls.length, 2, "Beta failure must not trigger a duplicate retry");
    assert.equal(calls[1].home, "beta");

    const keys = computeConversationLookupKeys(
      "gemini-4-neon",
      null,
      STICKY_TURN2,
      normalizeExplicitSessionKey("shared-thread"),
    );
    const entry = harness.gateway.context.sessions.lookup(keys, Date.now());
    assert.notEqual(entry, null, "Account A's sticky entry must survive Account B's non-sticky failure");
    assert.equal(entry?.accountId, "acc-alpha");

    harness.gateway.context.store.updateAccount("acc-alpha", { cooldownUntil: null });
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["Second answer"]) } },
      beta: { autoAuth: true, print: { events: [], exitCode: 1, stderr: "unexpected crash\n" } },
    });
    const recovered = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "shared-thread" },
      body: { model: "gemini-4-neon", messages: STICKY_TURN2 },
    });
    assert.equal(recovered.status, 200);
    const call = lastPrintCall(harness);
    assert.equal(call.home, "alpha");
    assert.equal(argValue(call.args, "--conversation"), "conv-fake");
    assert.equal(argValue(call.args, "-p"), "Second question");
    assert.equal((await latestLog(harness)).cacheReused, true);
  } finally {
    await harness.close();
  }
});

test("handlePreOutputFailure: sticky + warm server transient error falls back to --no-server instead of 503", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: {
        autoAuth: true,
        server: { active: false, startFails: false },
        print: { events: successStreamEvents(["First answer"]) },
      },
    });
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: STICKY_TURN1 },
    });
    assert.equal(first.status, 200);
    assert.equal(lastPrintCall(harness).args.includes("--server"), true);

    harness.configure({
      alpha: {
        autoAuth: true,
        server: { active: false, startFails: false },
        print: {
          failOnServer: true,
          serverFailStderr: "shared server crashed: 503 service unavailable\n",
          events: successStreamEvents(["Recovered via no-server"]),
        },
      },
    });
    const second = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: STICKY_TURN2 },
    });
    assert.equal(second.status, 200);
    assert.equal((second.body as Completion).choices[0].message.content, "Recovered via no-server");
    const calls = harness.printCalls();
    assert.equal(calls.length, 3);
    assert.equal(calls[1].args.includes("--server"), true);
    assert.equal(calls[1].args.includes("--conversation"), true);
    assert.equal(calls[2].args.includes("--no-server"), true);
    assert.equal(calls[2].args.includes("--conversation"), true);
    assert.equal(argValue(calls[2].args, "-p"), "Second question");
    const log = await latestLog(harness);
    assert.equal(log.status, "success");
    assert.equal(log.failoverAttempts, 0);
    assert.equal(log.cacheReused, true);
    assert.equal(harness.gateway.context.warm.getStats().active, 0);
  } finally {
    await harness.close();
  }
});

test("handlePreOutputFailure: tos_violation on a sticky attempt never sends a duplicate retry", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: {
        autoAuth: true,
        server: { active: true },
        print: { events: successStreamEvents(["First answer"]) },
      },
    });
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: STICKY_TURN1 },
    });
    assert.equal(first.status, 200);

    harness.configure({
      alpha: {
        autoAuth: true,
        server: { active: true },
        print: { events: [], exitCode: 1, stderr: "TOS_VIOLATION detected\n" },
      },
    });
    const second = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: STICKY_TURN2 },
    });
    assert.equal(second.status, 502);
    const calls = harness.printCalls();
    assert.equal(calls.length, 2, "tos_violation must never trigger a duplicate sticky retry");
    assert.equal(argValue(calls[1].args, "--conversation"), "conv-fake");
    assert.equal(calls[1].args.includes("--server"), true);
    const account = await harness.http("/api/accounts/acc-alpha");
    assert.equal((account.body as { account: { status: string } }).account.status, "tos_error");
  } finally {
    await harness.close();
  }
});

test("chat synchronous runner throw still releases the concurrency lease", async () => {
  const harness = await createTestHarness();
  try {
    const ctx = harness.gateway.context;
    const original = ctx.runner.runPrintStream;
    ctx.runner.runPrintStream = () => {
      throw new Error("sync boom");
    };
    const draft: ChatDraft = {
      requestId: "chatcmpl-sync-throw",
      created: Math.floor(Date.now() / 1000),
      startedAtMs: Date.now(),
      requestedModel: "gemini-4-neon",
      agyModel: "gemini-4-neon",
      effort: null,
      prompt: "hello",
      stream: false,
      bucket: "gemini",
      signal: new AbortController().signal,
    };
    try {
      await assert.rejects(runWithFailover(ctx, draft, undefined), /sync boom/u);
      assert.equal(ctx.tracker.total(), 0);
    } finally {
      ctx.runner.runPrintStream = original;
    }
  } finally {
    await harness.close();
  }
});
