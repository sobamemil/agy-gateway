import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import {
  createAcpResponseNormalizer,
  hasModelConfigOption,
  pipeNdjsonStream,
} from "../acp/protocol-normalize.js";

const SAMPLE_CONFIG_OPTIONS = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini Neon" },
      { value: "gemini-4-carbon", name: "Gemini Carbon" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
];

const SAMPLE_LEGACY_MODELS = {
  currentModelId: "gemini-4-neon-high",
  availableModels: [
    { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
    { modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
    { modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
  ],
};

function makeSessionResult(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    sessionId: "sess-abc-123",
    models: SAMPLE_LEGACY_MODELS,
    modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    configOptions: SAMPLE_CONFIG_OPTIONS,
    _meta: { traceId: "trace-1", note: "한글" },
    ...extra,
  };
}

function collectOutput(): { readonly stream: Writable; readonly readText: () => string; readonly readBuffer: () => Buffer } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  return {
    stream,
    readBuffer: () => Buffer.concat(chunks),
    readText: () => Buffer.concat(chunks).toString("utf8"),
  };
}

test("hasModelConfigOption validates select model options strictly", () => {
  assert.equal(hasModelConfigOption(SAMPLE_CONFIG_OPTIONS), true);
  assert.equal(hasModelConfigOption(undefined), false);
  assert.equal(hasModelConfigOption(null), false);
  assert.equal(hasModelConfigOption({ category: "model" }), false);
  assert.equal(hasModelConfigOption([]), false);
  assert.equal(
    hasModelConfigOption([{ id: "thought_level", category: "thought_level", type: "select", options: [{ value: "low" }] }]),
    false,
  );
  assert.equal(
    hasModelConfigOption([{ id: "model", category: "model", type: "select", options: [] }]),
    false,
  );
  assert.equal(
    hasModelConfigOption([{ id: "model", category: "model", type: "text", options: [{ value: "a" }] }]),
    false,
  );
});

test("normalizer strips result.models for session/new and session/load while preserving all other fields", () => {
  const normalizer = createAcpResponseNormalizer();
  normalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp" } }));
  normalizer.trackClientLine(
    JSON.stringify({ jsonrpc: "2.0", id: "load-2", method: "session/load", params: { sessionId: "sess-1" } }),
  );

  const newResponse = JSON.stringify({ jsonrpc: "2.0", id: 1, result: makeSessionResult() });
  const parsedNew = JSON.parse(normalizer.normalizeAgentLine(newResponse)) as {
    jsonrpc: string;
    id: number;
    result: Record<string, unknown>;
  };
  assert.equal(parsedNew.jsonrpc, "2.0");
  assert.equal(parsedNew.id, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(parsedNew.result, "models"), false);
  assert.equal(parsedNew.result.sessionId, "sess-abc-123");
  assert.deepEqual(parsedNew.result.modes, { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] });
  assert.deepEqual(parsedNew.result.configOptions, SAMPLE_CONFIG_OPTIONS);
  assert.deepEqual(parsedNew.result._meta, { traceId: "trace-1", note: "한글" });

  const loadResponse = JSON.stringify({ jsonrpc: "2.0", id: "load-2", result: makeSessionResult({ sessionId: "sess-1" }) });
  const parsedLoad = JSON.parse(normalizer.normalizeAgentLine(loadResponse)) as {
    id: string;
    result: Record<string, unknown>;
  };
  assert.equal(parsedLoad.id, "load-2");
  assert.equal(Object.prototype.hasOwnProperty.call(parsedLoad.result, "models"), false);
  assert.equal(parsedLoad.result.sessionId, "sess-1");
  assert.deepEqual(parsedLoad.result.configOptions, SAMPLE_CONFIG_OPTIONS);
});

test("normalizer distinguishes string vs numeric IDs and tracks unicode-escaped method names", () => {
  const normalizer = createAcpResponseNormalizer();
  normalizer.trackClientLine('{"jsonrpc":"2.0","id":"1","method":"session\\u002fnew","params":{}}');

  const numericResponse = JSON.stringify({ jsonrpc: "2.0", id: 1, result: makeSessionResult() });
  assert.equal(normalizer.normalizeAgentLine(numericResponse), numericResponse);

  const stringResponse = JSON.stringify({ jsonrpc: "2.0", id: "1", result: makeSessionResult() });
  const parsed = JSON.parse(normalizer.normalizeAgentLine(stringResponse)) as { result: Record<string, unknown> };
  assert.equal(Object.prototype.hasOwnProperty.call(parsed.result, "models"), false);
});

test("normalizer preserves result.models when configOptions lacks model category or keepLegacyModels is true", () => {
  const normalizer = createAcpResponseNormalizer();
  normalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session/new", params: {} }));
  const withoutModelOption = JSON.stringify({
    jsonrpc: "2.0",
    id: 10,
    result: {
      sessionId: "legacy-1",
      models: SAMPLE_LEGACY_MODELS,
      configOptions: [{ id: "mode", category: "mode", type: "select", options: [{ value: "default" }] }],
    },
  });
  assert.equal(normalizer.normalizeAgentLine(withoutModelOption), withoutModelOption);

  const legacyNormalizer = createAcpResponseNormalizer({ keepLegacyModels: true });
  legacyNormalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "session/new", params: {} }));
  const withModelOption = JSON.stringify({ jsonrpc: "2.0", id: 11, result: makeSessionResult() });
  assert.equal(legacyNormalizer.normalizeAgentLine(withModelOption), withModelOption);
});

test("normalizer passes through non-session responses, notifications, and cleans up tracked IDs on errors", () => {
  const normalizer = createAcpResponseNormalizer();
  normalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "initialize", params: {} }));
  normalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id: 6, method: "session/new", params: {} }));
  normalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/load", params: {} }));

  const initResponse = JSON.stringify({ jsonrpc: "2.0", id: 5, result: makeSessionResult() });
  assert.equal(normalizer.normalizeAgentLine(initResponse), initResponse);

  const notification = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: "hello" } });
  assert.equal(normalizer.normalizeAgentLine(notification), notification);

  const errorResponse = JSON.stringify({ jsonrpc: "2.0", id: 6, error: { code: -32000, message: "boom" } });
  assert.equal(normalizer.normalizeAgentLine(errorResponse), errorResponse);
  const laterReusedId = JSON.stringify({ jsonrpc: "2.0", id: 6, result: makeSessionResult() });
  assert.equal(normalizer.normalizeAgentLine(laterReusedId), laterReusedId);

  const agentRequest = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/request_permission", params: {} });
  assert.equal(normalizer.normalizeAgentLine(agentRequest), agentRequest);
  const realLoadResponse = JSON.stringify({ jsonrpc: "2.0", id: 7, result: makeSessionResult() });
  const parsedLoad = JSON.parse(normalizer.normalizeAgentLine(realLoadResponse)) as { result: Record<string, unknown> };
  assert.equal(Object.prototype.hasOwnProperty.call(parsedLoad.result, "models"), false);
});

test("normalizer enforces bounded FIFO cap of 256 tracked IDs", () => {
  const normalizer = createAcpResponseNormalizer();
  for (let id = 1; id <= 257; id += 1) {
    normalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id, method: "session/new", params: {} }));
  }

  const evictedResponse = JSON.stringify({ jsonrpc: "2.0", id: 1, result: makeSessionResult() });
  assert.equal(normalizer.normalizeAgentLine(evictedResponse), evictedResponse);

  const oldestRetained = JSON.stringify({ jsonrpc: "2.0", id: 2, result: makeSessionResult() });
  const parsedRetained = JSON.parse(normalizer.normalizeAgentLine(oldestRetained)) as { result: Record<string, unknown> };
  assert.equal(Object.prototype.hasOwnProperty.call(parsedRetained.result, "models"), false);

  const newest = JSON.stringify({ jsonrpc: "2.0", id: 257, result: makeSessionResult() });
  const parsedNewest = JSON.parse(normalizer.normalizeAgentLine(newest)) as { result: Record<string, unknown> };
  assert.equal(Object.prototype.hasOwnProperty.call(parsedNewest.result, "models"), false);
});

test("pipeNdjsonStream preserves split multi-byte UTF-8, CRLF endings, and trailing line without newline", async () => {
  const normalizer = createAcpResponseNormalizer();
  normalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: {} }));
  const source = new PassThrough();
  const output = collectOutput();

  const pipePromise = pipeNdjsonStream(source, output.stream, (line) => normalizer.normalizeAgentLine(line), {
    endTarget: true,
  });

  const line1 = `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: makeSessionResult({ _meta: { text: "한글 🚀" } }) })}\r\n`;
  const line2 = `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: "끝 😀" } })}\n`;
  const line3 = '{"jsonrpc":"2.0","method":"notify","params":{"tail":"마지막"}}';
  const bytes = Buffer.from(`${line1}${line2}${line3}`, "utf8");

  for (let index = 0; index < bytes.length; index += 1) {
    source.write(bytes.subarray(index, index + 1));
  }
  source.end();
  await pipePromise;

  const text = output.readText();
  assert.equal(text.includes("\uFFFD"), false);
  const firstEnd = text.indexOf("\r\n");
  assert.equal(firstEnd > 0, true);
  const parsedFirst = JSON.parse(text.slice(0, firstEnd)) as { result: Record<string, unknown> };
  assert.equal(Object.prototype.hasOwnProperty.call(parsedFirst.result, "models"), false);
  assert.deepEqual(parsedFirst.result._meta, { text: "한글 🚀" });
  const rest = text.slice(firstEnd + 2);
  assert.equal(rest, `${line2}${line3}`);
});

test("pipeNdjsonStream passes oversized lines through raw without corrupting subsequent lines", async () => {
  const normalizer = createAcpResponseNormalizer();
  normalizer.trackClientLine(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/new", params: {} }));
  const source = new PassThrough();
  const output = collectOutput();
  const seenLines: string[] = [];

  const pipePromise = pipeNdjsonStream(
    source,
    output.stream,
    (line) => {
      seenLines.push(line);
      return normalizer.normalizeAgentLine(line);
    },
    { endTarget: true, maxLineBytes: 1024 },
  );

  const oversized = `{"blob":"${"가".repeat(400)}"}\n`;
  const normal = `${JSON.stringify({ jsonrpc: "2.0", id: 42, result: makeSessionResult() })}\n`;
  const combined = Buffer.from(`${oversized}${normal}`, "utf8");
  for (let offset = 0; offset < combined.length; offset += 17) {
    source.write(combined.subarray(offset, offset + 17));
  }
  source.end();
  await pipePromise;

  assert.equal(seenLines.length, 1);
  const raw = output.readText();
  assert.equal(raw.startsWith(oversized), true);
  assert.equal(raw.includes("\uFFFD"), false);
  const parsed = JSON.parse(raw.slice(oversized.length).trim()) as { result: Record<string, unknown> };
  assert.equal(Object.prototype.hasOwnProperty.call(parsed.result, "models"), false);
});

test("pipeNdjsonStream handles backpressure, EPIPE targets, and endTarget false", async () => {
  const source = new PassThrough();
  const written: string[] = [];
  const slowTarget = new Writable({
    highWaterMark: 4,
    write(chunk, _encoding, callback) {
      written.push(chunk.toString("utf8"));
      setImmediate(callback);
    },
  });
  let targetEnded = false;
  slowTarget.on("finish", () => {
    targetEnded = true;
  });

  const pipePromise = pipeNdjsonStream(source, slowTarget, (line) => line, { endTarget: false });
  source.write("alpha\nbeta\ngamma\ndelta\n");
  source.end();
  await pipePromise;
  assert.equal(written.join(""), "alpha\nbeta\ngamma\ndelta\n");
  assert.equal(targetEnded, false);

  const brokenSource = new PassThrough();
  const brokenTarget = new Writable({
    write(_chunk, _encoding, callback) {
      const error = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
      callback(error);
    },
  });
  const brokenPromise = pipeNdjsonStream(brokenSource, brokenTarget, (line) => line, { endTarget: true });
  brokenSource.write("hello\n");
  brokenSource.end();
  await brokenPromise;
});

test("end-to-end piped stream normalizes a fake child process without truncating final frames", async () => {
  const fakeScript = [
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const req = JSON.parse(line);',
    '  if (req.method === "initialize") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, models: { keep: true } } }) + "\\n");',
    '  } else if (req.method === "session/new" || req.method === "session/load") {',
    `    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: ${JSON.stringify(makeSessionResult())} }) + "\\n");`,
    '  } else {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\\n");',
    '  }',
    '});',
  ].join("\n");

  const child = spawn(process.execPath, ["-e", fakeScript], { stdio: ["pipe", "pipe", "inherit"] });
  const normalizer = createAcpResponseNormalizer();
  const input = new PassThrough();
  const output = collectOutput();

  const stdinPipe = pipeNdjsonStream(
    input,
    child.stdin,
    (line) => {
      normalizer.trackClientLine(line);
      return line;
    },
    { endTarget: true },
  );
  const stdoutPipe = pipeNdjsonStream(
    child.stdout,
    output.stream,
    (line) => normalizer.normalizeAgentLine(line),
    { endTarget: false },
  );

  input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
  input.write('{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp"}}\n');
  input.write('{"jsonrpc":"2.0","id":3,"method":"session/load","params":{"sessionId":"s1"}}\n');
  input.write('{"jsonrpc":"2.0","id":4,"method":"session/set_config_option","params":{"configId":"model","value":"gemini-4-carbon"}}\n');
  input.end();

  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });
  await Promise.all([stdinPipe, stdoutPipe]);

  assert.equal(exitCode, 0);
  const messages = output
    .readText()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
  assert.equal(messages.length, 4);
  assert.deepEqual(messages[0].result.models, { keep: true });
  assert.equal(Object.prototype.hasOwnProperty.call(messages[1].result, "models"), false);
  assert.deepEqual(messages[1].result.configOptions, SAMPLE_CONFIG_OPTIONS);
  assert.equal(Object.prototype.hasOwnProperty.call(messages[2].result, "models"), false);
  assert.deepEqual(messages[3].result, { ok: true });
});
