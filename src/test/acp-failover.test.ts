import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AcpChild } from "../acp/child.js";
import {
  appendTurn, classifyAcpTurnFailure, decideFailoverAction, injectHandoffContext, MAX_HANDOFF_CHARS,
  possibleDiagnostic, renderHandoff, rewriteAgentMessageSessionId, rewriteClientMessageSessionId, trackSession, turnEffects,
} from "../acp/failover-core.js";
import { classifyAgyError } from "../core/quota.js";
import { MAX_FAILOVER_HOPS } from "../core/types.js";
import { createTestHarness, seedAccount } from "./server-harness.js";

const cli = fileURLToPath(new URL("../acp/cli.js", import.meta.url));
const fake = `#!/usr/bin/env node
const {appendFileSync} = require("node:fs");
const home = require("node:path").basename(process.env.HOME);
const input = require("node:readline").createInterface({input:process.stdin});
const sessionId = "session-" + home;
const send = value => console.log(JSON.stringify({jsonrpc:"2.0", ...value}));
const update = update => send({method:"session/update", params:{sessionId, update}});
const text = text => update({sessionUpdate:"agent_message_chunk",content:{type:"text",text}});
input.on("line", line => {
  const {id,method,params} = JSON.parse(line);
  appendFileSync(process.env.TRACE_PATH, JSON.stringify({home,id,method,params}) + "\\n");
  const scenario = process.env.SCENARIO;
  if (method === "initialize") {
    if (home !== "alpha") {
      update({sessionUpdate:"available_commands_update",availableCommands:[]});
      if (scenario === "bootstrap") return send({id,error:{code:-1,message:"token=private"}});
      if (scenario === "cancel") return console.error("waiting");
    }
    return send({id,result:{protocolVersion:1}});
  }
  if (method === "session/new" || method === "session/load") {
    return send({id,result:{sessionId,models:{},configOptions:[
      {id:"model",category:"model",type:"select",currentValue:"gemini-4-neon",options:[{value:"gemini-4-neon"}]}
    ]}});
  }
  if (params.sessionId !== sessionId) return send({id,error:{code:-1,message:"wrong session"}});
  if (scenario === "active-cancel" && method === "session/cancel") {
    return send({id:7,result:{stopReason:"cancelled"}});
  }
  if (scenario === "active-cancel" && id === 7) return;
  if (method !== "session/prompt") return send({id,result:{}});
  if (id === 7 && (home === "alpha" || scenario === "hops")) {
    if (scenario === "crash") {
      console.error("429 quota exhausted");
      process.exit(9);
    }
    if (scenario === "tool") update({sessionUpdate:"tool_call",toolCallId:"t",title:"edit",kind:"edit"});
    if (scenario === "partial") text("partial answer");
    if (scenario === "tool-end") {
      update({sessionUpdate:"tool_call_update",toolCallId:"t",kind:"read",content:[{stdout:"raw result"}]});
    }
    if (scenario === "executor" || scenario === "tool-end") {
      text("⚠ agent exec");
      text("utor error: 429 quota exhausted token=hidden");
      return send({id,result:{stopReason:"end_turn"}});
    }
    if (scenario === "individual-quota" || scenario === "individual-quota-tool") {
      if (scenario === "individual-quota-tool") {
        update({sessionUpdate:"tool_call",toolCallId:"t",title:"edit",kind:"edit"});
      }
      text("⚠");
      text(" Individual");
      text(" quota reached. Please upgrade your subscription to increase your limits. Resets in 2h22m27s.");
      return send({id,result:{stopReason:"end_turn"}});
    }
    if (scenario === "individual-quota-single") {
      text("⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h22m27s.");
      return send({id,result:{stopReason:"end_turn"}});
    }
    if (scenario === "third-party-usage-limit" || scenario === "third-party-usage-limit-tool") {
      if (scenario === "third-party-usage-limit-tool") {
        update({sessionUpdate:"tool_call",toolCallId:"t",title:"edit",kind:"edit"});
      }
      text("⚠");
      text(" 5-hour");
      text(" third-party");
      text(" usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 2h16m55s.");
      return send({id,result:{stopReason:"end_turn"}});
    }
    if (scenario === "third-party-usage-limit-single") {
      text("⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 2h16m55s.");
      return send({id,result:{stopReason:"end_turn"}});
    }
    if (scenario === "post-tool-prose") {
      update({sessionUpdate:"tool_call",toolCallId:"t",title:"read",kind:"read"});
      text("API");
      text(" usage");
      text(" limit: 100 requests per minute.");
      return send({id,result:{stopReason:"end_turn"}});
    }
    if (scenario === "post-tool-newline-prose") {
      update({sessionUpdate:"tool_call",toolCallId:"t",title:"read",kind:"read"});
      text("Reading completed.\\n");
      text("API");
      text(" usage");
      text(" limit: 100 requests per minute.");
      return send({id,result:{stopReason:"end_turn"}});
    }
    if (scenario === "post-tool-newline-executor") {
      update({sessionUpdate:"tool_call",toolCallId:"t",title:"read",kind:"read"});
      text("Reading completed.\\n");
      text("Agent ");
      text("executor error: 429 quota exhausted");
      return send({id,result:{stopReason:"end_turn"}});
    }
    if (scenario === "post-tool-newline-executor-single") {
      update({sessionUpdate:"tool_call",toolCallId:"t",title:"read",kind:"read"});
      text("Reading completed.\\n");
      text("Agent executor error: 429 quota exhausted");
      return send({id,result:{stopReason:"end_turn"}});
    }
    return send({id,error:{code:429,message:"429 quota exhausted"}});
  }
  text(home + " answer");
  send({id,result:{stopReason:"end_turn"}});
});
`;

interface Trace {
  home: string;
  id: string | number;
  method: string;
  params: { sessionId: string; prompt: { text: string }[]; value: string; modeId: string };
}
interface Frame {
  id?: number;
  result?: { sessionId?: string; models?: object; stopReason?: string };
  error?: { message: string; code: number };
  params?: { sessionId: string; update: { content?: { text: string }; sessionUpdate: string } };
}
const virtual = "session-alpha";
async function openSession(t: TestContext, scenario: string) {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  if (scenario === "exhausted") {
    harness.gateway.context.store.updateAccount("acc-beta", { status: "disabled" });
  }
  if (scenario === "hops") {
    seedAccount(harness, "gamma");
    seedAccount(harness, "omega");
  }
  const selections: Array<{ model?: string; excludeAccountIds?: string[] }> = [];
  const events: Array<{ event: string; sessionId: string; accountId: string; bucket?: string; errorKind?: string }> = [];
  harness.gateway.server.on("request", request => {
    const target = request.url === "/api/events/acp" ? events : selections;
    if (request.url === "/api/events/acp" || request.url === "/api/router/select") {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => target.push(JSON.parse(Buffer.concat(chunks).toString())));
    }
  });
  const binary = join(harness.root, "fixture.cjs");
  const tracePath = join(harness.root, "calls");
  writeFileSync(binary, fake, { mode: 0o755 });
  const trace = (): Trace[] => readFileSync(tracePath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const flags = new Map([["opt-out", "--no-failover"], ["legacy", "--legacy-models"]]);
  const flag = flags.get(scenario);
  const args = flag ? [flag] : [];
  const child = spawn(process.execPath, [cli, ...args], {
    env: {
      ...process.env, HOME: harness.hostHome, AGY_GATEWAY_HOME: harness.gatewayHome,
      AGY_BIN: binary, AGY_GATEWAY_URL: harness.baseUrl, TRACE_PATH: tracePath, SCENARIO: scenario,
    },
  });
  t.after(() => { child.kill("SIGTERM"); });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (id: number | undefined, method: string, params: object) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const updates: Frame[] = [];
  async function request(id: number, method: string, params: object): Promise<Frame> {
    send(id, method, params);
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, "unexpected exit before " + method);
      const frame = JSON.parse(line.value) as Frame;
      if (frame.id !== undefined) {
        assert.equal(frame.id, id);
        return frame;
      }
      assert.equal(frame.params?.sessionId, virtual);
      updates.push(frame);
    }
  }
  const prompt = (id: number, text: string) =>
    request(id, "session/prompt", { sessionId: virtual, prompt: [{ type: "text", text }] });
  await request(1, "initialize", { protocolVersion: 1 });
  const session = await request(2, "session/new", { cwd: "/tmp", mcpServers: [], _meta: { test: true } });
  assert.equal(session.result?.sessionId, virtual);
  assert.deepEqual(session.result?.models, scenario === "legacy" ? {} : undefined);
  await request(3, "session/set_config_option", { sessionId: virtual, configId: "model", value: "gemini-4-carbon" });
  await request(4, "session/set_config_option", { sessionId: virtual, configId: "thought_level", value: "high" });
  await request(5, "session/set_mode", { sessionId: virtual, modeId: "plan" });
  assert.equal((await prompt(6, "first token=confidential")).result?.stopReason, "end_turn");
  async function finish(expectExit = false, expectedCode = expectExit ? 1 : 0) {
    if (!expectExit) {
      child.stdin.end();
    }
    const [code] = await closed;
    assert.equal(code, expectedCode);
    const overview = await harness.http("/api/overview");
    assert.equal((overview.body as { activeRequests: number }).activeRequests, 0);
  }
  return { trace, prompt, request, updates, harness, finish, send, child, selections, events };
}

for (const scenario of [
  "retry", "crash", "executor", "individual-quota", "individual-quota-single",
  "third-party-usage-limit", "third-party-usage-limit-single",
]) {
  test("ACP transparent pre-tool recovery via " + scenario, { timeout: 10000 }, async (t) => {
    const session = await openSession(t, scenario);
    const reply = await session.prompt(7, "second");
    assert.equal(reply.result?.stopReason, "end_turn");
    assert.deepEqual(session.updates.map(frame => frame.params?.update.content?.text), ["alpha answer", "beta answer"]);
    assert.equal(session.selections[1].model, "gemini-4-carbon");
    assert.deepEqual(session.selections[1].excludeAccountIds, ["acc-alpha"]);
    const calls = session.trace().filter(call => call.home === "beta");
    assert.deepEqual(calls.map(call => call.method), ["initialize", "session/new", "session/set_config_option",
      "session/set_config_option", "session/set_mode", "session/prompt"]);
    assert.deepEqual(calls[1].params, { cwd: "/tmp", mcpServers: [], _meta: { test: true } });
    assert.deepEqual([calls[2].params.value, calls[3].params.value, calls[4].params.modeId], ["gemini-4-carbon", "high", "plan"]);
    assert.equal(calls[5].id, 7);
    assert.match(calls[5].params.prompt[0].text, /\[Session Handoff\].*first.*alpha answer.*second/s);
    assert.doesNotMatch(calls[5].params.prompt[0].text, /confidential/);
    assert.ok(session.harness.gateway.context.store.getAccount("acc-alpha")?.cooldownUntil);
    const loaded = await session.request(8, "session/load", { sessionId: virtual, cwd: "/tmp", mcpServers: [] });
    assert.equal(loaded.result?.sessionId, virtual);
    assert.equal(loaded.result?.models, undefined);
    await session.finish();
    const [first, second] = session.events.filter(entry => entry.event === "session_start");
    assert.notEqual(first.sessionId, second.sessionId);
    assert.deepEqual(session.events.map(({ event, accountId, sessionId }) => [event, accountId, sessionId]), [
      ...["session_start", "turn_start", "turn_end", "turn_start", "turn_end", "account_error"]
        .map(event => [event, "acc-alpha", first.sessionId]),
      ...["session_start", "turn_start", "turn_end", "session_end"]
        .map(event => [event, "acc-beta", second.sessionId]),
    ]);
    assert.equal(session.harness.gateway.context.tracker.sessionSnapshot().size, 0);
  });
}

test("ACP tool output prevents replay and supplies context on the next turn", { timeout: 10000 }, async (t) => {
  const session = await openSession(t, "tool");
  const failure = await session.prompt(7, "second");
  assert.equal(failure.error?.code, 429);
  assert.match(failure.error.message, /switched/i);
  assert.equal(session.updates.at(-1)?.params?.update.sessionUpdate, "tool_call");
  assert.equal((await session.prompt(8, "continue")).result?.stopReason, "end_turn");
  assert.equal(session.updates.at(-1)?.params?.update.content?.text, "beta answer");
  const prompts = session.trace().filter(call => call.method === "session/prompt");
  assert.deepEqual(prompts.map(call => call.id), [6, 7, 8]);
  assert.match(prompts[2].params.prompt[0].text, /Handoff.*second.*tool.*continue/is);
  await session.finish();
});

test("ACP multi-chunk individual quota after tool call swaps for next turn without replay", { timeout: 10000 }, async (t) => {
  const session = await openSession(t, "individual-quota-tool");
  const response = await session.prompt(7, "second");
  assert.equal(response.result?.stopReason, "end_turn");
  assert.doesNotMatch(JSON.stringify(session.updates), /Individual quota reached|⚠/);
  assert.match(session.updates.at(-1)?.params?.update.content?.text ?? "", /switched/i);
  assert.equal((await session.prompt(8, "continue")).result?.stopReason, "end_turn");
  assert.equal(session.updates.at(-1)?.params?.update.content?.text, "beta answer");
  const prompts = session.trace().filter(call => call.method === "session/prompt");
  assert.deepEqual(prompts.map(call => call.id), [6, 7, 8]);
  assert.match(prompts[2].params.prompt[0].text, /Session Handoff.*stopped mid-way/s);
  await session.finish();
});

test("ACP multi-chunk 5-hour third-party usage limit after tool call swaps for next turn without leak", { timeout: 10000 }, async (t) => {
  const session = await openSession(t, "third-party-usage-limit-tool");
  const response = await session.prompt(7, "second");
  assert.equal(response.result?.stopReason, "end_turn");
  assert.doesNotMatch(JSON.stringify(session.updates), /third-party usage limit|5-hour|⚠/);
  assert.match(session.updates.at(-1)?.params?.update.content?.text ?? "", /switched/i);
  assert.equal((await session.prompt(8, "continue")).result?.stopReason, "end_turn");
  assert.equal(session.updates.at(-1)?.params?.update.content?.text, "beta answer");
  const prompts = session.trace().filter(call => call.method === "session/prompt");
  assert.deepEqual(prompts.map(call => call.id), [6, 7, 8]);
  assert.match(prompts[2].params.prompt[0].text, /Session Handoff.*stopped mid-way/s);
  await session.finish();
});

for (const [scenario, expected] of [
  ["post-tool-prose", "API usage limit: 100 requests per minute."],
  ["post-tool-newline-prose", "Reading completed.\nAPI usage limit: 100 requests per minute."],
] as const) {
  test("ACP post-tool split prose never triggers diagnostic hold or failover (" + scenario + ")", { timeout: 10000 }, async (t) => {
    const session = await openSession(t, scenario);
    const response = await session.prompt(7, "second");
    assert.equal(response.result?.stopReason, "end_turn");
    const textChunks = session.updates
      .filter((frame) => frame.params?.update.sessionUpdate === "agent_message_chunk")
      .map((frame) => frame.params?.update.content?.text ?? "");
    assert.equal(textChunks.slice(1).join(""), expected);
    assert.equal(session.events.some((entry) => entry.event === "account_error"), false);
    assert.equal(session.selections.length, 1);
    await session.finish();
  });
}

for (const scenario of ["post-tool-newline-executor", "post-tool-newline-executor-single"] as const) {
  test("ACP post-tool newline executor error swaps for next turn (" + scenario + ")", { timeout: 10000 }, async (t) => {
    const session = await openSession(t, scenario);
    const response = await session.prompt(7, "second");
    assert.equal(response.result?.stopReason, "end_turn");
    assert.doesNotMatch(JSON.stringify(session.updates), /executor error/i);
    assert.match(session.updates.at(-1)?.params?.update.content?.text ?? "", /switched/i);
    assert.equal((await session.prompt(8, "continue")).result?.stopReason, "end_turn");
    assert.equal(session.updates.at(-1)?.params?.update.content?.text, "beta answer");
    assert.equal(session.events.some((entry) => entry.event === "account_error"), true);
    await session.finish();
  });
}

test("ACP 3P failover reports bucket 3p and selects a 3P-eligible fallback account", { timeout: 10000 }, async (t) => {
  const session = await openSession(t, "third-party-usage-limit");
  const store = session.harness.gateway.context.store;
  const gamma = seedAccount(session.harness, "gamma");
  const beta = store.getAccount("acc-beta");
  assert.ok(beta?.quota && gamma.account.quota);
  const futureReset = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
  store.updateAccount("acc-beta", {
    quota: {
      ...beta.quota,
      thirdParty5h: { remainingPct: 0, resetAt: futureReset, disabled: false },
      thirdPartyWeekly: { remainingPct: 0, resetAt: futureReset, disabled: false },
    },
  });
  store.updateAccount("acc-gamma", {
    quota: {
      ...gamma.account.quota,
      thirdParty5h: { remainingPct: 80, resetAt: futureReset, disabled: false },
      thirdPartyWeekly: { remainingPct: 80, resetAt: futureReset, disabled: false },
    },
  });
  await session.request(30, "session/set_config_option", { sessionId: virtual, configId: "model", value: "claude-sonnet-5-5" });
  const reply = await session.prompt(7, "second 3p");
  assert.equal(reply.result?.stopReason, "end_turn");
  assert.equal(session.updates.at(-1)?.params?.update.content?.text, "gamma answer");
  const accountError = session.events.find((entry) => entry.event === "account_error");
  assert.ok(accountError);
  assert.equal(accountError.accountId, "acc-alpha");
  assert.equal(accountError.bucket, "3p");
  assert.equal(accountError.errorKind, "rate_limit");
  await session.finish();
});

test("quota diagnostic detection handles modifier prefixes and streamed chunks without holding normal prose", () => {
  const sample = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h22m27s.";
  assert.equal(classifyAgyError(sample).kind, "rate_limit");
  const classified = classifyAcpTurnFailure({ endTurnText: sample });
  assert.equal(classified?.kind, "rate_limit");
  assert.ok(classified);
  assert.equal(decideFailoverAction({
    classification: classified, sawToolCall: false, emittedOutputToClient: false, hopCount: 0, maxHops: MAX_FAILOVER_HOPS,
  }), "retry_turn");
  assert.equal(decideFailoverAction({
    classification: classified, sawToolCall: true, emittedOutputToClient: true, hopCount: 0, maxHops: MAX_FAILOVER_HOPS,
  }), "swap_for_next_turn");

  const modifiers = [
    "individual", "personal", "account", "team", "org", "organization",
    "workspace", "user", "daily", "weekly", "hourly", "5-hour", "5h", "model", "api",
  ];
  for (const modifier of modifiers) {
    for (const state of ["reached", "exceeded", "exhausted"]) {
      const text = `⚠ ${modifier} quota ${state}.`;
      assert.equal(classifyAcpTurnFailure({ endTurnText: text })?.kind, "rate_limit", text);
      assert.equal(possibleDiagnostic(text), true, text);
    }
  }

  for (const compound of [
    "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 2h16m55s.",
    "⚠ 5-hour third-party usage_limit_reached.",
    "⚠ Weekly third-party usage limit reached.",
    "⚠ 5-hour Gemini usage limit reached.",
    "⚠ 5-hour third-party usage limit exceeded.",
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h22m27s.",
    "⚠ organization third-party quota exhausted.",
    "⚠ 3p usage limit hit.",
    "⚠ Usage limit.",
    "⚠ Usage limit",
    "Usage limit.",
  ]) {
    assert.equal(classifyAgyError(compound).kind, "rate_limit", compound);
    assert.equal(classifyAcpTurnFailure({ endTurnText: compound })?.kind, "rate_limit", compound);
    assert.equal(possibleDiagnostic(compound), true, compound);
  }

  for (const phrase of [
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h22m27s.",
    "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 2h16m55s.",
    "⚠ 5-hour third-party usage_limit_reached.",
    "⚠ Usage limit.",
    "⚠ Usage limit",
    "Usage limit.",
    "HTTP 429 Too Many Requests",
    "Rate limit exceeded",
    "RateLimit exceeded",
    "RateLimited.",
    "You hit your weekly limit",
    "You've hit your usage limit",
    "You have hit your weekly limit",
    "QuotaExceeded",
    "ResourceExhausted",
    "Agent executor error: boom",
  ]) {
    for (let k = 1; k <= phrase.length; k += 1) {
      const slice = phrase.slice(0, k);
      assert.equal(possibleDiagnostic(slice), true, `slice(${k})=${JSON.stringify(slice)} of ${JSON.stringify(phrase)}`);
    }
  }

  for (const prose of [
    "I hit the Individual quota reached message yesterday.",
    "Team quota reached 100% last week.",
    "The team quota reached 100% last week.",
    "I hit the 5-hour third-party usage limit reached error.",
    "API usage limit: 100 requests per minute.",
    "API usage limit: see the terms of service for details.",
    "API usage limit error handling should distinguish VALIDATION_REQUIRED from 429.",
    "5-hour sleep is recommended for recovery.",
    "Third-party libraries should be audited.",
    "Gemini can explain how this works.",
    "Individual plans include priority support.",
    "Individual pricing starts at $20.",
    "The answer is 42.",
    "Here is the plan:",
    "Sure, let me check.",
    "I can help with that.",
  ]) {
    assert.equal(classifyAcpTurnFailure({ endTurnText: prose }), undefined, prose);
    assert.equal(possibleDiagnostic(prose), false, prose);
  }
  assert.equal(
    classifyAcpTurnFailure({ endTurnText: "Rate limit exceeded; see the terms of service for details." }),
    undefined,
  );
  assert.equal(
    classifyAcpTurnFailure({ endTurnText: "Rate limit exceeded; VALIDATION_REQUIRED is handled separately." }),
    undefined,
  );
  assert.equal(
    classifyAcpTurnFailure({ endTurnText: "⚠ API usage limit error handling should distinguish VALIDATION_REQUIRED from 429." }),
    undefined,
  );
  assert.equal(
    classifyAcpTurnFailure({ endTurnText: "⚠ Agent executor error: terms of service violation" })?.kind,
    "tos_violation",
  );
});

for (const scenario of ["partial", "tool-end"]) {
  test("ACP never repeats a visible turn after " + scenario, { timeout: 10000 }, async (t) => {
    const session = await openSession(t, scenario);
    const response = await session.prompt(7, "second");
    if (scenario === "partial") {
      assert.match(response.error?.message ?? "", /switched/i);
      assert.equal(session.updates.at(-1)?.params?.update.content?.text, "partial answer");
    } else {
      assert.equal(response.result?.stopReason, "end_turn");
      assert.match(session.updates.at(-1)?.params?.update.content?.text ?? "", /switched/i);
      assert.doesNotMatch(JSON.stringify(session.updates), /hidden/);
    }
    await session.prompt(8, "continue");
    await session.prompt(9, "last");
    const prompts = session.trace().filter(call => call.method === "session/prompt");
    assert.deepEqual(prompts.map(call => call.id), [6, 7, 8, 9]);
    assert.match(prompts[2].params.prompt[0].text, /Session Handoff.*stopped mid-way/s);
    assert.doesNotMatch(prompts[2].params.prompt[0].text, /raw result|hidden/);
    assert.equal(prompts[3].params.prompt[0].text, "last");
    await session.finish();
  });
}

for (const scenario of ["exhausted", "bootstrap", "opt-out", "legacy", "hops"] as const) {
  test("ACP bounded failure handling for " + scenario, { timeout: 10000 }, async (t) => {
    const session = await openSession(t, scenario);
    const reply = await session.prompt(7, "second");
    assert.ok(reply.error);
    assert.doesNotMatch(reply.error.message, /private/);
    const trace = session.trace();
    const starts = trace.filter(call => call.method === "initialize");
    const count = { exhausted: 1, bootstrap: 2, "opt-out": 1, legacy: 1, hops: 3 };
    assert.equal(starts.length, count[scenario]);
    if (scenario === "opt-out" || scenario === "legacy") {
      assert.equal(reply.error.message, "429 quota exhausted");
    }
    await session.finish(scenario === "bootstrap" || scenario === "exhausted");
    if (scenario === "opt-out" || scenario === "legacy") {
      assert.deepEqual(session.events.map(entry => entry.event),
        ["session_start", "turn_start", "turn_end", "turn_start", "turn_end", "session_end"]);
    }
  });
}

test("session/cancel settles the current turn and keeps the child for the next prompt", { timeout: 10000 }, async t => {
  const session = await openSession(t, "active-cancel");
  const { tracker } = session.harness.gateway.context;
  const started = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  session.harness.gateway.server.on("request", (request, response) => {
    if (request.url === "/api/events/acp") {
      response.on("finish", () => {
        if (session.events.filter(entry => entry.event === "turn_start").length === 2) {
          if (tracker.total() === 1) {
            started.resolve();
          } else {
            ended.resolve();
          }
        }
      });
    }
  });
  const reply = session.prompt(7, "wait");
  await started.promise;
  session.send(undefined, "session/cancel", { sessionId: virtual });
  assert.equal((await reply).result?.stopReason, "cancelled");
  await ended.promise;
  assert.equal(tracker.total(), 0);
  assert.equal((await session.prompt(8, "continue")).result?.stopReason, "end_turn");
  await session.finish();
  assert.equal(session.selections.length, 1);
});

test("session/cancel interrupts replacement setup and releases the new lease", { timeout: 10000 }, async (t) => {
  const session = await openSession(t, "cancel");
  const ready = once(session.child.stderr, "data");
  const response = session.prompt(7, "second");
  await ready;
  session.send(undefined, "session/cancel", { sessionId: virtual });
  assert.equal((await response).result?.stopReason, "cancelled");
  await session.finish(true, 0);
  assert.equal(session.trace().filter(call => call.id === 7).length, 1);
});

test("SIGTERM stops the replacement and records session_end", { timeout: 10000 }, async (t) => {
  const session = await openSession(t, "retry");
  assert.equal((await session.prompt(7, "second")).result?.stopReason, "end_turn");
  session.child.kill("SIGTERM");
  await session.finish(true);
  const response = await session.harness.http("/api/logs?interface=acp");
  const logs = (response.body as { logs: Array<{ accountId: string; status: string }> }).logs;
  assert.equal(logs.length, 2);
  assert.equal(logs[0].accountId, "acc-beta");
  assert.equal(logs[1].status, "rate_limited");
});

test("session state follows successful requests, load, and notifications without mutating frames", () => {
  const initializeParams = { protocolVersion: 1 };
  const initial = trackSession({}, { method: "initialize", params: initializeParams }, {});
  const loaded = trackSession(initial, { method: "session/load", params: {
    sessionId: "client", cwd: "/tmp", mcpServers: [], _meta: { key: 1 },
  } }, { modes: { currentModeId: "plan" }, configOptions: [{ id: "model", currentValue: "m1" }] });
  assert.deepEqual(loaded.initializeParams, initializeParams);
  assert.deepEqual(loaded.sessionNewParams, { cwd: "/tmp", mcpServers: [], _meta: { key: 1 } });
  assert.equal(loaded.currentModel, "m1");
  assert.equal(loaded.currentMode, "plan");
  const state = { ...loaded, activeChildSessionId: "child" };
  const frame = { params: { sessionId: "client" }, result: { sessionId: "client" } };
  const sent = rewriteClientMessageSessionId(frame, state);
  assert.deepEqual(sent, { params: { sessionId: "child" }, result: { sessionId: "child" } });
  assert.deepEqual(rewriteAgentMessageSessionId(sent, state), frame);
  assert.equal(frame.params.sessionId, "client");
  const model = trackSession(state, { method: "session/set_model", params: { modelId: "m2" } }, {});
  const mode = trackSession(model, { method: "session/update", params: {
    update: { sessionUpdate: "current_mode_update", currentModeId: "edit" },
  } });
  const updated = trackSession(mode, { method: "session/update", params: {
    update: { sessionUpdate: "config_option_update", configOptions: [{ id: "thought_level", currentValue: "low" }] },
  } });
  assert.equal(updated.currentMode, "edit");
  assert.equal(updated.currentModel, "m2");
  assert.equal(updated.currentThoughtLevel, "low");
});

test("handoff keeps recent prose, redacts secrets, and preserves caller content", () => {
  const turns = Array.from({ length: 40 }, (_, index) => ({
    userText: "turn-" + index + " token=private " + "a".repeat(5000),
    assistantText: "Bearer confidential " + "b".repeat(6000), toolNames: ["edit", "edit"],
  }));
  const history = turns.reduce<ReturnType<typeof appendTurn>>(appendTurn, []);
  const handoff = renderHandoff(history);
  assert.ok(handoff.length <= MAX_HANDOFF_CHARS);
  assert.match(handoff, /turn-39/);
  assert.doesNotMatch(handoff, /turn-0|private|confidential/);
  const params = { prompt: [{ type: "image" }, { type: "text", text: "hello" }] };
  const injected = injectHandoffContext(params, handoff);
  assert.equal(params.prompt[1].text, "hello");
  assert.match(JSON.stringify(injected), /image.*Session Handoff.*hello/);
  assert.match(JSON.stringify(injectHandoffContext({ prompt: [] }, handoff)), /Session Handoff/);
});

test("retry requires an eligible failure, remaining hops and zero observable effects", () => {
  const classification = classifyAcpTurnFailure({ error: { message: "429 quota exhausted" } });
  assert.ok(classification);
  const facts = { classification, sawToolCall: false, emittedOutputToClient: false, hopCount: 0, maxHops: MAX_FAILOVER_HOPS };
  assert.equal(decideFailoverAction(facts), "retry_turn");
  assert.equal(decideFailoverAction({ ...facts, hopCount: 2 }), "none");
  assert.equal(decideFailoverAction({ ...facts, emittedOutputToClient: true }), "swap_for_next_turn");
  const permission = turnEffects({ method: "session/request_permission" });
  assert.equal(permission.sawToolCall, true);
  assert.equal(decideFailoverAction({ ...facts, ...permission }), "swap_for_next_turn");
  for (const sessionUpdate of ["tool_call", "tool_call_update", "agent_thought_chunk", "agent_message_chunk"]) {
    const effects = turnEffects({ method: "session/update", params: { update: { sessionUpdate } } });
    assert.equal(effects.emittedOutputToClient, true);
    assert.equal(effects.sawToolCall, sessionUpdate.startsWith("tool"));
  }
  for (const message of ["TOS_VIOLATION 429", "VALIDATION_REQUIRED", "invalid request"]) {
    const blocked = classifyAcpTurnFailure({ error: { message } });
    assert.ok(blocked);
    assert.equal(decideFailoverAction({ ...facts, classification: blocked }), "none");
  }
  for (const endTurnText of ["I wrote a test for 429 quota exhausted", "Rate limits apply per minute.",
    "429 errors can be handled with backoff.", "Usage limits vary by model."]) {
    assert.equal(classifyAcpTurnFailure({ endTurnText }), undefined);
  }
  for (const endTurnText of ["Rate limit exceeded", "429 quota exhausted", "RESOURCE_EXHAUSTED", "Quota exhausted"]) {
    assert.equal(classifyAcpTurnFailure({ endTurnText })?.kind, "rate_limit");
  }
  assert.equal(classifyAcpTurnFailure({ stderr: "503 unavailable" })?.kind, "transient");
});

test("an already cancelled child launch skips daemon selection and release", async (t) => {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  const requests: string[] = [];
  harness.gateway.server.on("request", request => requests.push(request.url ?? ""));
  const signal = AbortSignal.abort();
  const options = {
    gatewayUrl: { baseUrl: harness.baseUrl, loopback: true }, authToken: null,
    bucket: "auto", dbPath: join(harness.gatewayHome, "state.db"), extraArgs: [], legacyModels: false, failover: true,
  } as const;
  await assert.rejects(AcpChild.open(options, ["acc-alpha"], "gemini-4-neon", signal, assert.fail),
    { name: "AbortError" });
  assert.deepEqual(requests, []);
});

for (const [event, frame] of [
  ["plan", { method: "session/update", params: { update: { sessionUpdate: "plan", entries: [] } } }],
  ["read", { method: "fs/read_text_file", id: 0 }],
  ["terminal", { method: "terminal/create", id: "cmd" }],
  ["extension", { method: "_custom/request", id: "custom" }],
] as const) {
  test("observable ACP activity prevents replay after " + event, () => {
    const classification = classifyAcpTurnFailure({ error: { code: 429, message: "quota exhausted" } });
    assert.ok(classification);
    const effects = turnEffects(frame);
    assert.equal(decideFailoverAction({ classification, ...effects, hopCount: 0, maxHops: MAX_FAILOVER_HOPS }),
      "swap_for_next_turn");
  });
}
