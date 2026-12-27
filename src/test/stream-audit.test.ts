import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgyRunner } from "../cli/agy-runner.js";
import { INITIAL_AGY_STREAM_STATE, consumeAgyStreamLine } from "../core/openai-format.js";
import { installFakeAgy, successStreamEvents } from "./fakes.js";
import { lastPrintCall, latestLog, type Completion, type ErrorEntry } from "./chat-helpers.js";
import { createTestHarness, seedAccount } from "./server-harness.js";

const SYSTEM = { role: "system", content: "Be concise." };
const TURN1 = [SYSTEM, { role: "user", content: "First question" }];
const STEP_PARTIAL = {
  event: "step_update",
  step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "partial answer" },
};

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

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("B3: exit 0 with partial text and no terminal result is transient incompleteStream and never cached", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    seedAccount(harness, "alpha");
    harness.configure({
      alpha: { autoAuth: true, print: { events: [{ event: "init" }, STEP_PARTIAL], exitCode: 0 } },
    });
    const account = harness.gateway.context.store.getAccount("acc-alpha");
    assert.notEqual(account, null);
    const runnerResult = await harness.gateway.context.runner.runPrintStream(
      { homePath: account?.homePath ?? "", proxyUrl: null },
      { model: "gemini-4-neon", prompt: "partial" },
    );
    assert.equal(runnerResult.ok, false);
    if (!runnerResult.ok) {
      assert.equal(runnerResult.kind, "transient");
      assert.equal(runnerResult.incompleteStream, true);
      assert.equal(runnerResult.code, "incomplete_stream");
    }
    const response = await harness.http("/v1/chat/completions", {
      method: "POST",
      headers: { "x-session-id": "partial-thread" },
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(response.status, 503);
    const errorBody = response.body as ErrorEntry;
    assert.equal(errorBody.error.type, "api_error");
    assert.equal(errorBody.error.code, "incomplete_stream");
    assert.match(errorBody.error.message, /terminal result/i);
    const log = await latestLog(harness);
    assert.equal(log.status, "error");
    assert.equal(log.attemptErrors[0].kind, "transient");
    assert.equal(harness.gateway.context.sessions.getStats().size, 0, "incomplete stream must never be cached");
  } finally {
    await harness.close();
  }
});

test("B3: divergent final response marks divergentFinal and never records a sticky entry", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [
            { event: "init", conversation_id: "conv-fake" },
            {
              event: "step_update",
              step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "Streamed text" },
            },
            { event: "result", result: { status: "SUCCESS", response: "Different final text" } },
          ],
        },
      },
    });
    const account = harness.gateway.context.store.getAccount("acc-alpha");
    const runnerResult = await harness.gateway.context.runner.runPrintStream(
      { homePath: account?.homePath ?? "", proxyUrl: null },
      { model: "gemini-4-neon", prompt: "diverge" },
    );
    assert.equal(runnerResult.ok, true);
    if (runnerResult.ok) {
      assert.equal(runnerResult.divergentFinal, true);
      assert.equal(runnerResult.text, "Streamed text");
    }
    const first = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: TURN1 },
    });
    assert.equal(first.status, 200);
    assert.equal((first.body as Completion).choices[0].message.content, "Streamed text");
    assert.equal(harness.gateway.context.sessions.getStats().size, 0, "divergent stream must not be cached");
    harness.configure({
      alpha: { autoAuth: true, print: { events: successStreamEvents(["Followup"]) } },
    });
    const turn2Messages = [...TURN1, { role: "assistant", content: "Streamed text" }, { role: "user", content: "Next" }];
    const second = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", reasoning_effort: "high", messages: turn2Messages },
    });
    assert.equal(second.status, 200);
    assert.equal(lastPrintCall(harness).args.includes("--conversation"), false);
  } finally {
    await harness.close();
  }
});

test("B4: full result.error text drives classification and chat failover uses run.kind, not the truncated summary", async () => {
  const harness = await createTestHarness();
  try {
    const longRateLimit = `${"w".repeat(500)} HTTP 429 Too Many Requests`;
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [
            { event: "init" },
            { event: "result", result: { status: "ERROR", error: longRateLimit } },
          ],
          exitCode: 0,
        },
      },
      beta: { autoAuth: true, print: { events: successStreamEvents(["Beta after rate limit"]) } },
    });
    const response = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Tail error failover" }] },
    });
    assert.equal(response.status, 200);
    assert.equal((response.body as Completion).choices[0].message.content, "Beta after rate limit");
    const log = await latestLog(harness);
    assert.equal(log.accountAlias, "beta");
    assert.equal(log.failoverAttempts, 1);
    assert.equal(log.attemptErrors[0].kind, "rate_limit");

    const streamed = consumeAgyStreamLine(
      INITIAL_AGY_STREAM_STATE,
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: { message: `${"m".repeat(450)} VALIDATION_REQUIRED`, code: "" } },
      }),
    );
    assert.equal(streamed.state.hasResult, true);
    assert.equal(streamed.state.resultStatus, "ERROR");
    assert.equal(streamed.state.resultError?.includes("VALIDATION_REQUIRED"), true);
    assert.equal((streamed.state.resultError ?? "").length > 450, true, "result.error stays un-truncated");
  } finally {
    await harness.close();
  }
});

test("B4: tail result.error TOS_VIOLATION is classified tos_violation and blocks failover", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [
            { event: "init" },
            { event: "result", result: { status: "ERROR", error: `${"z".repeat(500)} TOS_VIOLATION` } },
          ],
          exitCode: 0,
        },
      },
      beta: { autoAuth: true, print: { events: successStreamEvents(["SHOULD NOT APPEAR"]) } },
    });
    const callsBefore = harness.printCalls().length;
    const response = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Tail TOS" }] },
    });
    assert.equal(response.status, 502);
    const body = response.body as ErrorEntry;
    assert.equal(body.error.type, "permission_error");
    assert.equal(body.error.code, "tos_violation");
    assert.deepEqual(
      harness.printCalls().slice(callsBefore).map((call) => call.home),
      ["alpha"],
      "tos_violation must never failover",
    );
    const account = await harness.http("/api/accounts/acc-alpha");
    assert.equal((account.body as { account: { status: string } }).account.status, "tos_error");

    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [
            { event: "init" },
            {
              event: "result",
              result: {
                status: "ERROR",
                error: { message: `${"q".repeat(450)} VALIDATION_REQUIRED`, code: "" },
              },
            },
          ],
          exitCode: 0,
        },
      },
    });
    const validation = await harness.gateway.context.runner.runPrintStream(
      {
        homePath: harness.gateway.context.store.getAccount("acc-alpha")?.homePath ?? "",
        proxyUrl: null,
      },
      { model: "gemini-4-neon", prompt: "object error" },
    );
    assert.equal(validation.ok, false);
    if (!validation.ok) {
      assert.equal(validation.kind, "validation_required");
    }
  } finally {
    await harness.close();
  }
});

test("B8: stderr chatter, blank lines, malformed lines, and unknown events never reset the silence watchdog", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-noise-"));
  const fake = installFakeAgy(root);
  const homePath = join(root, "watch-home");
  mkdirSync(homePath, { recursive: true, mode: 0o700 });
  const runner = new AgyRunner({
    binary: fake.scriptPath,
    hostHome: root,
    accountsRoot: join(root, "gateway", "accounts"),
    sandboxCwd: join(root, "gateway", "sandbox-cwd"),
    baseEnv: fake.env,
    printTimeoutMs: 3000,
    watchdogTickMs: 20,
  });
  try {
    fake.writeConfig({
      logFile: fake.logPath,
      usagePayload: null,
      default: {
        autoAuth: true,
        print: {
          hang: true,
          noiseIntervalMs: 25,
          noiseLines: ["", "not json at all", JSON.stringify({ event: "heartbeat" })],
          noiseStderr: "stderr chatter that must not feed the watchdog\n",
        },
      },
    });
    const startedAt = Date.now();
    const result = await runner.runPrintStream(
      { homePath, proxyUrl: null },
      { model: "gemini-4-neon", prompt: "noisy hang", idleTimeoutMs: 140, watchdogTickMs: 20 },
    );
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "stream_idle_timeout");
    }
    assert.equal(elapsedMs < 1500, true, `noise must not extend silence (${elapsedMs}ms)`);
    const call = fake.readCalls().find((entry) => entry.args.includes("stream-json"));
    assert.notEqual(call, undefined);
    if (call !== undefined) {
      await waitFor(() => !processAlive(call.pid), 2500, "noisy child to die");
    }
    const eventsHome = join(root, "events-home");
    mkdirSync(eventsHome, { recursive: true, mode: 0o700 });
    fake.writeConfig({
      logFile: fake.logPath,
      usagePayload: null,
      default: {
        autoAuth: true,
        print: { delayMs: 70, events: successStreamEvents(["a", "b", "c"]) },
      },
    });
    const healthy = await runner.runPrintStream(
      { homePath: eventsHome, proxyUrl: null },
      { model: "gemini-4-neon", prompt: "valid stream events", idleTimeoutMs: 180, watchdogTickMs: 20 },
    );
    assert.equal(healthy.ok, true, "valid init/step_update/result lines must keep resetting silence");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
