import assert from "node:assert/strict";
import { test } from "node:test";
import {
  INITIAL_AGY_STREAM_STATE,
  MODEL_CATALOG,
  SSE_DONE,
  buildCompletionResponse,
  buildDeltaSse,
  buildErrorSse,
  buildFinishSse,
  buildRoleSse,
  consumeAgyStreamLine,
  extractAgyUsage,
  listOpenAiModels,
  openAiMessagesToPrompt,
  resolveModelAndEffort,
  toOpenAiUsage,
  validateEffort,
  validateModelName,
  type AgyStreamSignal,
  type AgyStreamState,
} from "../core/openai-format.js";
import { successStreamEvents } from "./fakes.js";

const FIXED_USAGE = { inputTokens: 120, outputTokens: 9, thinkingTokens: 4, cacheReadTokens: 30, totalTokens: 163 };

function parseSseJson(sse: string): unknown {
  const dataLine = sse
    .split("\n")
    .find((line) => line.startsWith("data: "));
  assert.notEqual(dataLine, undefined, `missing data line in ${JSON.stringify(sse)}`);
  return JSON.parse((dataLine as string).slice("data: ".length)) as unknown;
}

interface StreamRunResult {
  readonly state: AgyStreamState;
  readonly signals: readonly AgyStreamSignal[];
  readonly deltas: readonly string[];
}

function runStream(lines: readonly string[]): StreamRunResult {
  const signals: AgyStreamSignal[] = [];
  const deltas: string[] = [];
  let state = INITIAL_AGY_STREAM_STATE;
  for (const line of lines) {
    const consumed = consumeAgyStreamLine(state, line);
    state = consumed.state;
    for (const signal of consumed.signals) {
      signals.push(signal);
      if (signal.kind === "delta") {
        deltas.push(signal.text);
      }
    }
  }
  return { state, signals, deltas };
}

test("openAiMessagesToPrompt passes a lone user message through and structures multi-turn chats", () => {
  const single = openAiMessagesToPrompt([{ role: "user", content: "Explain WAL mode briefly." }]);
  assert.deepEqual(single, { ok: true, value: "Explain WAL mode briefly." });

  const multi = openAiMessagesToPrompt([
    { role: "system", content: "Be concise." },
    { role: "user", content: [{ type: "text", text: "First question" }] },
    { role: "assistant", content: "First answer" },
    { role: "user", content: [{ type: "text", text: "Second question" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
  ]);
  assert.equal(multi.ok, true);
  if (multi.ok) {
    assert.equal(
      multi.value,
      "[System]\nBe concise.\n\n[User]\nFirst question\n\n[Assistant]\nFirst answer\n\n[User]\nSecond question\n[image omitted]",
    );
  }
  const repeat = openAiMessagesToPrompt([
    { role: "system", content: "Be concise." },
    { role: "user", content: "Question" },
  ]);
  assert.deepEqual(
    repeat,
    openAiMessagesToPrompt([
      { role: "system", content: "Be concise." },
      { role: "user", content: "Question" },
    ]),
  );
});

test("openAiMessagesToPrompt rejects empty or malformed message arrays", () => {
  assert.equal(openAiMessagesToPrompt([]).ok, false);
  assert.equal(openAiMessagesToPrompt("hello").ok, false);
  assert.equal(openAiMessagesToPrompt([{ role: "user", content: "   " }]).ok, false);
  assert.equal(openAiMessagesToPrompt([{ role: "user", content: 42 }]).ok, false);
  assert.equal(openAiMessagesToPrompt([{ content: "missing role" }]).ok, false);
  assert.equal(openAiMessagesToPrompt([{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }]).ok, true);
});

test("converts captured agy stream-json NDJSON into OpenAI SSE chunks and non-streaming JSON", () => {
  const events = successStreamEvents(["Hello", " world"], { usage: FIXED_USAGE });
  const rawLines = events.map((event) => JSON.stringify(event));
  rawLines.splice(3, 0, JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE", text_delta: "" } }));
  const { state, signals, deltas } = runStream(rawLines);
  assert.deepEqual(deltas, ["Hello", " world"]);
  assert.equal(state.text, "Hello world");
  assert.equal(state.malformedCount, 0);
  assert.equal(state.hasResult, true);
  assert.equal(state.resultStatus, "SUCCESS");
  assert.deepEqual(state.usage, FIXED_USAGE);
  assert.equal(signals.some((signal) => signal.kind === "init"), true);
  const ignored = signals.filter((signal) => signal.kind === "ignored");
  assert.equal(ignored.length, 1, "empty DONE step_update should be ignored");
  const resultSignal = signals.find((signal) => signal.kind === "result");
  assert.notEqual(resultSignal, undefined);
  if (resultSignal !== undefined && resultSignal.kind === "result") {
    assert.equal(resultSignal.status, "SUCCESS");
    assert.equal(resultSignal.response, "Hello world");
    assert.deepEqual(resultSignal.usage, FIXED_USAGE);
  }

  const id = "chatcmpl-test";
  const created = 1_767_000_000;
  const model = "gemini-4-neon";
  const roleChunk = parseSseJson(buildRoleSse(id, created, model)) as {
    object: string;
    choices: { delta: { role: string }; finish_reason: null }[];
  };
  assert.equal(roleChunk.object, "chat.completion.chunk");
  assert.equal(roleChunk.choices[0].delta.role, "assistant");
  assert.equal(roleChunk.choices[0].finish_reason, null);

  const deltaChunk = parseSseJson(buildDeltaSse(id, created, model, "Hello")) as {
    choices: { delta: { content: string } }[];
  };
  assert.equal(deltaChunk.choices[0].delta.content, "Hello");

  const finishChunk = parseSseJson(buildFinishSse(id, created, model, "stop", state.usage)) as {
    choices: { delta: Record<string, never>; finish_reason: string }[];
    usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number; completion_tokens_details: { reasoning_tokens: number }; prompt_tokens_details: { cached_tokens: number } };
  };
  assert.equal(finishChunk.choices[0].finish_reason, "stop");
  assert.equal(finishChunk.usage.prompt_tokens, 120);
  assert.equal(finishChunk.usage.completion_tokens, 9);
  assert.equal(finishChunk.usage.total_tokens, 163);
  assert.equal(finishChunk.usage.prompt_tokens_details.cached_tokens, 30);
  assert.equal(finishChunk.usage.completion_tokens_details.reasoning_tokens, 4);
  assert.equal(SSE_DONE, "data: [DONE]\n\n");

  const completion = buildCompletionResponse({ id, created, model, state }) as {
    object: string;
    choices: { message: { role: string; content: string }; finish_reason: string }[];
    usage: { total_tokens: number };
  };
  assert.equal(completion.object, "chat.completion");
  assert.equal(completion.choices[0].message.role, "assistant");
  assert.equal(completion.choices[0].message.content, "Hello world");
  assert.equal(completion.choices[0].finish_reason, "stop");
  assert.equal(completion.usage.total_tokens, 163);
  assert.deepEqual(toOpenAiUsage(FIXED_USAGE).completion_tokens_details, { reasoning_tokens: 4 });
});

test("emits a fallback delta from result.response and appends only missing prefix remainders", () => {
  const onlyResult = runStream([
    JSON.stringify({ event: "init" }),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Fallback response", usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } }),
  ]);
  assert.deepEqual(onlyResult.deltas, ["Fallback response"]);
  assert.equal(onlyResult.state.text, "Fallback response");

  const prefixRemainder = runStream([
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "Hello" } }),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Hello world" } }),
  ]);
  assert.deepEqual(prefixRemainder.deltas, ["Hello", " world"]);
  assert.equal(prefixRemainder.state.text, "Hello world");

  const diverged = runStream([
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "Streamed" } }),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Different final text" } }),
  ]);
  assert.deepEqual(diverged.deltas, ["Streamed"]);
  assert.equal(diverged.state.text, "Streamed");
});

test("quarantines malformed NDJSON lines with redacted previews and continues streaming", () => {
  const lines = [
    JSON.stringify({ event: "init" }),
    '{"broken":',
    '"access_token":"ya29.super-secret-token-value"',
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "ok" } }),
    "not json at all " + "x".repeat(400),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
  ];
  const { state, signals, deltas } = runStream(lines);
  assert.equal(state.malformedCount, 3);
  assert.deepEqual(deltas, ["ok"]);
  assert.equal(state.text, "ok");
  assert.equal(state.hasResult, true);
  const malformed = signals.filter((signal) => signal.kind === "malformed");
  assert.equal(malformed.length, 3);
  for (const signal of malformed) {
    if (signal.kind === "malformed") {
      assert.equal(signal.preview.includes("super-secret"), false);
      assert.equal([...signal.preview].length <= 163, true);
      assert.equal(signal.lineNumber >= 2, true);
    }
  }
});

test("non-SUCCESS result and error events surface errors instead of fake success", () => {
  const failedResult = runStream([
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "partial" } }),
    JSON.stringify({ event: "result", result: { status: "ERROR", response: "quota exhausted on weekly limit" } }),
  ]);
  assert.equal(failedResult.state.text, "partial");
  assert.equal(failedResult.state.resultStatus, "ERROR");
  assert.equal(failedResult.state.errorMessage, "quota exhausted on weekly limit");
  assert.equal(failedResult.signals.some((signal) => signal.kind === "error"), true);
  assert.equal(failedResult.signals.some((signal) => signal.kind === "result"), false);
  const completion = buildCompletionResponse({ id: "x", created: 1, model: "m", state: failedResult.state }) as {
    choices: { finish_reason: string }[];
  };
  assert.equal(completion.choices[0].finish_reason, "error");

  const errorEvent = runStream([JSON.stringify({ event: "error", error: { message: "TOS_VIOLATION token=secret-value" } })]);
  assert.equal(errorEvent.state.errorMessage?.includes("secret-value"), false);
  assert.equal(errorEvent.signals.some((signal) => signal.kind === "error"), true);

  const errorSse = parseSseJson(buildErrorSse("upstream failed", "rate_limit")) as {
    error: { message: string; type: string; code: string; param: null };
  };
  assert.deepEqual(errorSse.error, { message: "upstream failed", type: "upstream_error", code: "rate_limit", param: null });
});

test("usage extraction tolerates missing fields and falls back to summed totals", () => {
  assert.deepEqual(extractAgyUsage({ input_tokens: 10, output_tokens: 5, thinking_tokens: 2 }), {
    inputTokens: 10,
    outputTokens: 5,
    thinkingTokens: 2,
    cacheReadTokens: 0,
    totalTokens: 17,
  });
  assert.equal(extractAgyUsage("not a record"), null);
  assert.deepEqual(extractAgyUsage({ input_tokens: -5, total_tokens: "bad" }), {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  });
});

test("model catalog, model/effort resolution, and input validators are stable", () => {
  assert.deepEqual(
    MODEL_CATALOG.map((entry) => entry.id),
    ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-helium", "claude-opus-5-5", "claude-sonnet-5-5"],
  );
  const models = listOpenAiModels();
  assert.equal(models.object, "list");
  assert.equal(models.data.length, 6);
  assert.equal(models.data.find((model) => model.id === "claude-opus-5-5")?.agy_bucket, "3p");
  assert.equal(models.data.find((model) => model.id === "gemini-helium")?.agy_bucket, "gemini");

  assert.deepEqual(resolveModelAndEffort("gemini-4-neon-high", null), { model: "gemini-4-neon", effort: "high" });
  assert.deepEqual(resolveModelAndEffort("claude-opus-5-5-xhigh", null), { model: "claude-opus-5-5", effort: "xhigh" });
  assert.deepEqual(resolveModelAndEffort("gemini-4-neon-low", "medium"), { model: "gemini-4-neon", effort: "medium" });
  assert.deepEqual(resolveModelAndEffort("claude-opus-5-5", "high"), { model: "claude-opus-5-5", effort: "high" });
  assert.deepEqual(resolveModelAndEffort("claude-sonnet-5-5", null), { model: "claude-sonnet-5-5", effort: null });
  assert.deepEqual(resolveModelAndEffort("gemini-4-neon-turbo", null), { model: "gemini-4-neon-turbo", effort: null });

  assert.equal(validateModelName("gemini-4-neon").ok, true);
  assert.equal(validateModelName("--evil").ok, false);
  assert.equal(validateModelName("model with spaces").ok, false);
  assert.deepEqual(validateEffort("HIGH"), { ok: true, value: "high" });
  assert.deepEqual(validateEffort(null), { ok: true, value: null });
  assert.equal(validateEffort("turbo").ok, false);
});
