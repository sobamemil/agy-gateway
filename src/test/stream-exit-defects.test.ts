import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgyRunner } from "../cli/agy-runner.js";
import { INITIAL_AGY_STREAM_STATE, consumeAgyStreamLine } from "../core/openai-format.js";
import { installFakeAgy, successStreamEvents } from "./fakes.js";
import { latestLog, type Completion, type ErrorEntry } from "./chat-helpers.js";
import { createTestHarness } from "./server-harness.js";

test("D2: late deltas after terminal and malformed result payloads are rejected without feeding watchdog", () => {
  let state = INITIAL_AGY_STREAM_STATE;
  const init1 = consumeAgyStreamLine(state, JSON.stringify({ event: "init", conversation_id: "c1" }));
  assert.equal(init1.progress, true);
  state = init1.state;

  const initDup = consumeAgyStreamLine(state, JSON.stringify({ event: "init", conversation_id: "c2" }));
  assert.equal(initDup.progress, false, "duplicate init must not reset watchdog");
  assert.equal(initDup.state.conversationId, "c1");
  state = initDup.state;

  const emptyStep = consumeAgyStreamLine(
    state,
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "" } }),
  );
  assert.equal(emptyStep.progress, false, "empty step_update must not reset watchdog");

  const bogusStep = consumeAgyStreamLine(
    state,
    JSON.stringify({ event: "step_update", step_update: { step_type: "heartbeat" } }),
  );
  assert.equal(bogusStep.progress, false, "non-response step_update must not reset watchdog");

  const missingStepPayload = consumeAgyStreamLine(state, JSON.stringify({ event: "step_update" }));
  assert.equal(missingStepPayload.progress, false);
  assert.equal(missingStepPayload.state.malformedCount, state.malformedCount + 1);

  const delta = consumeAgyStreamLine(
    state,
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "done" } }),
  );
  assert.equal(delta.progress, true);
  state = delta.state;

  const malformedResults = [
    { event: "result" },
    { event: "result", result: null },
    { event: "result", result: "oops" },
    { event: "result", result: { status: "" } },
    { event: "result", result: { status: "SUCCESS", response: 123 } },
  ];
  for (const payload of malformedResults) {
    const res = consumeAgyStreamLine(state, JSON.stringify(payload));
    assert.equal(res.progress, false, `malformed result must not reset watchdog: ${JSON.stringify(payload)}`);
    assert.equal(res.state.hasResult, false, `malformed result must not mark terminal: ${JSON.stringify(payload)}`);
    assert.equal(res.state.malformedCount, state.malformedCount + 1);
  }

  const malformedErrorObj = consumeAgyStreamLine(
    state,
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done", error: {} } }),
  );
  assert.equal(malformedErrorObj.progress, false);
  assert.equal(malformedErrorObj.signals[0].kind, "error", "non-null malformed result.error must fail");
  assert.notEqual(malformedErrorObj.state.errorMessage, null);

  const terminal = consumeAgyStreamLine(
    state,
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } }),
  );
  assert.equal(terminal.state.hasResult, true);
  state = terminal.state;

  const lateDelta = consumeAgyStreamLine(
    state,
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "LATE" } }),
  );
  assert.equal(lateDelta.progress, false);
  assert.equal(lateDelta.state.text, "done", "late delta after result must be ignored");
  assert.equal(lateDelta.signals.some((signal) => signal.kind === "delta"), false);

  const lateResult = consumeAgyStreamLine(
    state,
    JSON.stringify({ event: "result", result: { status: "ERROR", error: "late error" } }),
  );
  assert.equal(lateResult.progress, false);
  assert.equal(lateResult.state.resultStatus, "SUCCESS");
  assert.equal(lateResult.state.errorMessage, null);

  const errored = consumeAgyStreamLine(
    INITIAL_AGY_STREAM_STATE,
    JSON.stringify({ event: "error", error: { message: "TOS_VIOLATION" } }),
  );
  assert.equal(errored.progress, false);
  const deltaAfterError = consumeAgyStreamLine(
    errored.state,
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "BAD" } }),
  );
  assert.equal(deltaAfterError.progress, false);
  assert.equal(deltaAfterError.state.text, "");
  assert.equal(deltaAfterError.signals.some((signal) => signal.kind === "delta"), false);
});

test("D2 E2E: duplicate init, empty step_update, heartbeat step_update, and malformed result never reset watchdog", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-d2-watchdog-"));
  const fake = installFakeAgy(root);
  const homePath = join(root, "home");
  mkdirSync(homePath, { recursive: true, mode: 0o700 });
  const runner = new AgyRunner({
    binary: fake.scriptPath,
    hostHome: root,
    accountsRoot: join(root, "accounts"),
    sandboxCwd: join(root, "sandbox"),
    baseEnv: fake.env,
    printTimeoutMs: 2500,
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
          noiseIntervalMs: 20,
          noiseLines: [
            JSON.stringify({ event: "init", conversation_id: "c-noise" }),
            JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "" } }),
            JSON.stringify({ event: "step_update", step_update: { step_type: "heartbeat" } }),
            JSON.stringify({ event: "result", result: null }),
          ],
        },
      },
    });
    const started = Date.now();
    const result = await runner.runPrintStream(
      { homePath, proxyUrl: null },
      { model: "gemini-4-neon", prompt: "noise test", idleTimeoutMs: 140, watchdogTickMs: 20 },
    );
    const elapsedMs = Date.now() - started;
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "stream_idle_timeout");
    }
    assert.equal(elapsedMs < 1500, true, `non-progress noise extended silence (${elapsedMs}ms)`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("D3: exit 0 without result preserves explicit ToS, validation, and authentication classifications", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [
            { event: "init" },
            { event: "step_update", step_update: { step_type: "agent_response", text_delta: "partial" } },
          ],
          stderr: "TOS_VIOLATION detected without result\n",
          exitCode: 0,
        },
      },
      beta: { autoAuth: true, print: { events: successStreamEvents(["MUST NOT RUN"]) } },
    });
    const tosResp = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "tos exit 0" }] },
    });
    assert.equal(tosResp.status, 502);
    assert.equal((tosResp.body as ErrorEntry).error.code, "tos_violation");
    assert.equal(harness.printCalls().length, 1, "tos_violation on exit 0 must block failover");
    assert.equal(harness.gateway.context.store.getAccount("acc-alpha")?.status, "tos_error");

    harness.gateway.context.store.updateAccount("acc-alpha", { status: "ok", statusReason: null, lastError: null });
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [{ event: "init" }],
          stderr: "401 login required: token expired\n",
          exitCode: 0,
        },
      },
      beta: { autoAuth: true, print: { events: successStreamEvents(["beta recovered auth"]) } },
    });
    const authResp = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "auth exit 0" }] },
    });
    assert.equal(authResp.status, 200);
    assert.equal((authResp.body as Completion).choices[0].message.content, "beta recovered auth");
    assert.equal(harness.gateway.context.store.getAccount("acc-alpha")?.status, "needs_login");
    assert.equal((await latestLog(harness)).attemptErrors[0].kind, "authentication");

    harness.gateway.context.store.updateAccount("acc-alpha", { status: "ok", statusReason: null, lastError: null });
    const callsBeforeValidation = harness.printCalls().length;
    harness.configure({
      alpha: {
        autoAuth: true,
        print: {
          events: [{ event: "init" }, { event: "error", error: { message: "VALIDATION_REQUIRED" } }],
          exitCode: 0,
        },
      },
    });
    const valResp = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "val exit 0" }] },
    });
    assert.equal(valResp.status, 502);
    assert.equal((valResp.body as ErrorEntry).error.code, "validation_required");
    assert.equal(harness.printCalls().length, callsBeforeValidation + 1);
  } finally {
    await harness.close();
  }
});
