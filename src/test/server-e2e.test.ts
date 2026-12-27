import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { successStreamEvents } from "./fakes.js";
import {
  argValue,
  chunkText,
  latestLog,
  lastPrintCall,
  parseSse,
  setAlphaStatus,
  type AccountBody,
  type Chunk,
  type Completion,
  type ErrorEntry,
} from "./chat-helpers.js";
import { createTestHarness } from "./server-harness.js";

const harnessPromise = createTestHarness();

after(async () => {
  await (await harnessPromise).close();
});

test("E2E: GET /health and /api/overview", async () => {
  const harness = await harnessPromise;
  const health = await harness.http("/health");
  assert.equal(health.status, 200);
  const healthBody = health.body as { ok: boolean; status: string; name: string };
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.status, "ok");
  assert.equal(healthBody.name, "agy-gateway");
  const overview = await harness.http("/api/overview");
  assert.equal(overview.status, 200);
  const body = overview.body as {
    ok: boolean;
    accounts: { total: number; ok: number; exhaustedThirdParty: number };
    settings: { strategy: string; reservePct: number; maxConcurrentPerAccount: number };
    activeRequests: number;
    loginSessions: number;
    poller: { running: boolean };
  };
  assert.equal(body.ok, true);
  assert.equal(body.accounts.total, 2);
  assert.equal(body.accounts.ok, 2);
  assert.equal(body.accounts.exhaustedThirdParty, 2);
  assert.equal(body.settings.strategy, "fill_first");
  assert.equal(body.settings.reservePct, 10);
  assert.equal(body.settings.maxConcurrentPerAccount, 2);
  assert.equal(body.activeRequests, 0);
  assert.equal(body.loginSessions, 0);
  assert.equal(body.poller.running, false);
});

test("E2E: GET /api/accounts lists decorated accounts in priority order", async () => {
  const harness = await harnessPromise;
  const response = await harness.http("/api/accounts");
  assert.equal(response.status, 200);
  const body = response.body as { ok: boolean; accounts: AccountBody["account"][] };
  assert.equal(body.ok, true);
  assert.deepEqual(body.accounts.map((account) => account.alias), ["alpha", "beta"]);
  assert.equal(body.accounts[0].effectiveRemaining.gemini, 5.75);
  assert.equal(body.accounts[0].effectiveRemaining.thirdParty, 0);
  assert.equal(body.accounts[0].activeConcurrency, 0);
  assert.equal(body.accounts[0].mode, "isolated");
});

test("E2E: GET /v1/models exposes the six gateway models", async () => {
  const harness = await harnessPromise;
  const response = await harness.http("/v1/models");
  assert.equal(response.status, 200);
  const body = response.body as { object: string; data: { id: string; object: string }[] };
  assert.equal(body.object, "list");
  assert.deepEqual(
    body.data.map((model) => model.id),
    ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-helium", "claude-opus-5-5", "claude-sonnet-5-5"],
  );
  assert.equal(body.data.every((model) => model.object === "model"), true);
});

test("E2E: static console assets are served with correct types and traversal is blocked", async () => {
  const harness = await harnessPromise;
  const index = await harness.http("/");
  assert.equal(index.status, 200);
  assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(index.text, /AGY Gateway/);
  const html = await harness.http("/index.html");
  assert.equal(html.status, 200);
  assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
  const css = await harness.http("/styles.css");
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
  assert.match(css.text, /--bg:/);
  const app = await harness.http("/app.js");
  assert.equal(app.status, 200);
  assert.equal(app.headers.get("content-type"), "text/javascript; charset=utf-8");
  const module = await harness.http("/api.js");
  assert.equal(module.status, 200);
  assert.equal(module.headers.get("content-type"), "text/javascript; charset=utf-8");
  const favicon = await harness.http("/favicon.svg");
  assert.equal(favicon.status, 200);
  assert.equal(favicon.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.equal((await harness.http("/missing.js")).status, 404);
  const encoded = await harness.http("/..%2fpackage.json");
  assert.equal(encoded.status, 404);
  assert.equal(encoded.text.includes("devDependencies"), false);
  assert.equal((await harness.http("/%2e%2e/package.json")).status, 404);
  assert.equal((await harness.http("/package.json")).status, 404);
});

test("E2E: non-streaming chat runs agy in the selected HOME and records usage", async () => {
  const harness = await harnessPromise;
  harness.configure({
    alpha: {
      autoAuth: true,
      print: {
        events: successStreamEvents(["Hello ", "from ", "alpha"], {
          usage: { inputTokens: 100, outputTokens: 12, thinkingTokens: 3, cacheReadTokens: 7, totalTokens: 122 },
        }),
      },
    },
  });
  const response = await harness.http("/v1/chat/completions", {
    method: "POST",
    body: {
      model: "gemini-4-neon",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Say hello" },
      ],
    },
  });
  assert.equal(response.status, 200);
  const body = response.body as Completion;
  assert.match(body.id, /^chatcmpl-/);
  assert.equal(body.object, "chat.completion");
  assert.equal(body.model, "gemini-4-neon");
  assert.equal(body.choices[0].message.content, "Hello from alpha");
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.equal(body.usage.prompt_tokens, 100);
  assert.equal(body.usage.completion_tokens, 12);
  assert.equal(body.usage.total_tokens, 122);
  assert.equal(body.usage.prompt_tokens_details.cached_tokens, 7);
  assert.equal(body.usage.completion_tokens_details.reasoning_tokens, 3);

  const call = lastPrintCall(harness);
  assert.equal(call.home, "alpha");
  assert.equal(call.args.includes("--no-server"), true);
  assert.equal(call.args.includes("--disable-slash-commands"), true);
  assert.equal(argValue(call.args, "--output-format"), "stream-json");
  assert.equal(argValue(call.args, "--model"), "gemini-4-neon");
  assert.equal(argValue(call.args, "-p"), "[System]\nBe brief.\n\n[User]\nSay hello");
  assert.equal(call.args.includes("--effort"), false);

  const log = await latestLog(harness);
  assert.equal(log.requestId, body.id);
  assert.equal(log.status, "success");
  assert.equal(log.accountId, "acc-alpha");
  assert.equal(log.accountAlias, "alpha");
  assert.equal(log.model, "gemini-4-neon");
  assert.equal(log.bucket, "gemini");
  assert.equal(log.httpStatus, 200);
  assert.equal(log.promptTokens, 100);
  assert.equal(log.completionTokens, 12);
  assert.equal(log.totalTokens, 122);
  assert.equal(log.failoverAttempts, 0);
  assert.deepEqual(log.attemptErrors, []);
});

test("E2E: streaming chat emits OpenAI SSE chunks, effort suffix, and [DONE]", async () => {
  const harness = await harnessPromise;
  harness.configure({
    alpha: {
      autoAuth: true,
      print: {
        events: successStreamEvents(["Streamed ", "answer"], {
          usage: { inputTokens: 50, outputTokens: 6, thinkingTokens: 1, cacheReadTokens: 2, totalTokens: 57 },
        }),
      },
    },
  });
  const response = await harness.http("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-4-neon-high", stream: true, messages: [{ role: "user", content: "Stream please" }] },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  const parsed = parseSse(response.text);
  assert.equal(parsed.done, true);
  assert.equal(parsed.items.length, 4);
  const chunks = parsed.items as Chunk[];
  assert.equal(chunks[0].object, "chat.completion.chunk");
  assert.equal(chunks[0].choices[0].delta.role, "assistant");
  assert.equal(chunkText(parsed.items), "Streamed answer");
  assert.equal(chunks[3].choices[0].finish_reason, "stop");
  assert.equal(chunks[3].usage?.total_tokens, 57);
  assert.equal(chunks[0].id, response.headers.get("x-request-id"));

  const call = lastPrintCall(harness);
  assert.equal(call.home, "alpha");
  assert.equal(argValue(call.args, "--model"), "gemini-4-neon");
  assert.equal(argValue(call.args, "--effort"), "high");
  assert.equal(argValue(call.args, "-p"), "Stream please");
  const log = await latestLog(harness);
  assert.equal(log.status, "success");
  assert.equal(log.accountAlias, "alpha");
  assert.equal(log.model, "gemini-4-neon-high");
  assert.equal(log.promptTokens, 50);
  assert.equal(log.completionTokens, 6);
  assert.equal(log.totalTokens, 57);
});

test("E2E: exhausted 3p bucket returns 429 all_exhausted without spawning agy", async () => {
  const harness = await harnessPromise;
  const callsBefore = harness.printCalls().length;
  const response = await harness.http("/v1/chat/completions", {
    method: "POST",
    body: { model: "claude-opus-5-5", messages: [{ role: "user", content: "Use Opus" }] },
  });
  assert.equal(response.status, 429);
  const body = response.body as { error: { code: string; type: string; message: string } };
  assert.equal(body.error.code, "all_exhausted");
  assert.equal(body.error.type, "rate_limit_error");
  assert.match(body.error.message, /quota/i);
  assert.equal(harness.printCalls().length, callsBefore);
  const log = await latestLog(harness);
  assert.equal(log.status, "error");
  assert.equal(log.httpStatus, 429);
  assert.equal(log.bucket, "3p");
  assert.equal(log.accountId, null);
  assert.equal(log.failoverAttempts, 0);
});

test("E2E failure injection: alpha 429 fails over before output and logs the attempt", async () => {
  const harness = await harnessPromise;
  harness.configure({
    alpha: { autoAuth: true, print: { events: [], stderr: "HTTP 429 Too Many Requests: quota exhausted\n", exitCode: 1 } },
    beta: {
      autoAuth: true,
      print: { events: successStreamEvents(["Beta ", "recovered"], { usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 } }) },
    },
  });
  const callsBefore = harness.printCalls().length;
  const response = await harness.http("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Failover nonstream" }] },
  });
  assert.equal(response.status, 200);
  const body = response.body as Completion;
  assert.equal(body.choices[0].message.content, "Beta recovered");
  const calls = harness.printCalls();
  assert.equal(calls.length, callsBefore + 2);
  assert.deepEqual(calls.slice(-2).map((call) => call.home), ["alpha", "beta"]);

  const log = await latestLog(harness);
  assert.equal(log.requestId, body.id);
  assert.equal(log.status, "success");
  assert.equal(log.accountId, "acc-beta");
  assert.equal(log.accountAlias, "beta");
  assert.equal(log.failoverAttempts, 1);
  assert.equal(log.attemptErrors.length, 1);
  assert.equal(log.attemptErrors[0].accountId, "acc-alpha");
  assert.equal(log.attemptErrors[0].accountAlias, "alpha");
  assert.equal(log.attemptErrors[0].kind, "rate_limit");
  assert.match(log.attemptErrors[0].message, /429/);
  assert.equal(log.httpStatus, 200);

  const accounts = await harness.http("/api/accounts");
  const alpha = (accounts.body as { accounts: AccountBody["account"][] }).accounts.find((account) => account.id === "acc-alpha");
  assert.equal(alpha?.cooling, true);
  assert.equal(typeof alpha?.cooldownUntil, "string");
  assert.match(alpha?.lastError ?? "", /429/);
});

test("E2E failure injection: non-streaming retries even when agy emitted partial text", async () => {
  const harness = await harnessPromise;
  await setAlphaStatus(harness, "ok");
  harness.configure({
    alpha: {
      autoAuth: true,
      print: {
        events: [
          { event: "init" },
          { event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "Unflushed partial" } },
        ],
        stderr: "HTTP 429 Too Many Requests: quota exhausted\n",
        exitCode: 1,
      },
    },
    beta: { autoAuth: true, print: { events: successStreamEvents(["Beta nonstream recovery"]) } },
  });
  const response = await harness.http("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Partial nonstream failover" }] },
  });
  assert.equal(response.status, 200);
  const body = response.body as Completion;
  assert.equal(body.choices[0].message.content, "Beta nonstream recovery");
  const log = await latestLog(harness);
  assert.equal(log.status, "success");
  assert.equal(log.accountAlias, "beta");
  assert.equal(log.failoverAttempts, 1);
  assert.equal(log.attemptErrors[0].accountAlias, "alpha");
  assert.equal(log.attemptErrors[0].kind, "rate_limit");
});

test("E2E failure injection: streaming 429 fails over before first delta without leaking error", async () => {
  const harness = await harnessPromise;
  await setAlphaStatus(harness, "ok");
  harness.configure({
    alpha: { autoAuth: true, print: { events: [], stderr: "HTTP 429 Too Many Requests: quota exhausted\n", exitCode: 1 } },
    beta: { autoAuth: true, print: { events: successStreamEvents(["Beta ", "stream"], { usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 } }) } },
  });
  const response = await harness.http("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "Failover stream" }] },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.equal(response.text.includes("429"), false);
  const parsed = parseSse(response.text);
  assert.equal(parsed.done, true);
  assert.equal(chunkText(parsed.items), "Beta stream");
  const log = await latestLog(harness);
  assert.equal(log.status, "success");
  assert.equal(log.accountAlias, "beta");
  assert.equal(log.failoverAttempts, 1);
  assert.equal(log.attemptErrors[0].accountAlias, "alpha");
  assert.equal(log.attemptErrors[0].kind, "rate_limit");
});

test("E2E failure injection: no failover after first delta; mid-stream 429 ends SSE with error", async () => {
  const harness = await harnessPromise;
  await setAlphaStatus(harness, "ok");
  harness.configure({
    alpha: {
      autoAuth: true,
      print: {
        events: [
          { event: "init" },
          { event: "step_update", step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "Partial from alpha" } },
        ],
        stderr: "HTTP 429 Too Many Requests: quota exhausted\n",
        exitCode: 1,
      },
    },
    beta: { autoAuth: true, print: { events: successStreamEvents(["SHOULD NOT APPEAR"]) } },
  });
  const callsBefore = harness.printCalls().length;
  const response = await harness.http("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "Midstream failure" }] },
  });
  assert.equal(response.status, 200);
  const parsed = parseSse(response.text);
  assert.equal(parsed.done, true);
  assert.equal(chunkText(parsed.items), "Partial from alpha");
  const errorEntry = parsed.items.find((item): item is ErrorEntry => typeof item === "object" && item !== null && "error" in item);
  assert.notEqual(errorEntry, undefined);
  assert.equal(errorEntry?.error.code, "rate_limit");
  assert.equal(response.text.includes("SHOULD NOT APPEAR"), false);
  assert.deepEqual(harness.printCalls().slice(callsBefore).map((call) => call.home), ["alpha"]);

  const log = await latestLog(harness);
  assert.equal(log.status, "error");
  assert.equal(log.accountAlias, "alpha");
  assert.equal(log.failoverAttempts, 0);
  assert.equal(log.attemptErrors.length, 1);
  assert.equal(log.httpStatus, 200);
  assert.match(log.error ?? "", /quota exhausted/);
});

test("E2E: authentication failure fails over and marks the failed account needs_login", async () => {
  const harness = await harnessPromise;
  await setAlphaStatus(harness, "ok");
  harness.configure({
    alpha: { autoAuth: true, print: { events: [], stderr: "401 login required: token expired\n", exitCode: 1 } },
    beta: { autoAuth: true, print: { events: successStreamEvents(["after relogin"]) } },
  });
  const response = await harness.http("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-4-neon", messages: [{ role: "user", content: "Auth failover" }] },
  });
  assert.equal(response.status, 200);
  assert.equal((response.body as Completion).choices[0].message.content, "after relogin");
  const log = await latestLog(harness);
  assert.equal(log.bucket, "gemini");
  assert.equal(log.accountAlias, "beta");
  assert.equal(log.failoverAttempts, 1);
  assert.equal(log.attemptErrors[0].kind, "authentication");
  const accounts = await harness.http("/api/accounts");
  const alpha = (accounts.body as { accounts: AccountBody["account"][] }).accounts.find((account) => account.id === "acc-alpha");
  assert.equal(alpha?.status, "needs_login");
  assert.match(alpha?.lastError ?? "", /login required/);
});

test("E2E safety: host import is idempotent and DELETE never removes the host home", async () => {
  const harness = await harnessPromise;
  const hostBefore = readdirSync(harness.hostHome).sort();
  const installationPath = join(harness.hostHome, ".gemini", "installation_id");
  const installationBefore = readFileSync(installationPath, "utf8");
  const imported = await harness.http("/api/accounts/import-host", { method: "POST" });
  assert.equal(imported.status, 201);
  const importedBody = imported.body as {
    ok: boolean;
    alreadyImported: boolean;
    warning: string | null;
    account: AccountBody["account"];
  };
  assert.equal(importedBody.ok, true);
  assert.equal(importedBody.alreadyImported, false);
  assert.equal(importedBody.warning, null);
  assert.equal(importedBody.account.mode, "host");
  assert.equal(importedBody.account.homePath, harness.hostHome);
  assert.equal(importedBody.account.alias, "host");
  assert.equal(importedBody.account.status, "ok");
  assert.notEqual(importedBody.account.quota, null);
  assert.deepEqual(readdirSync(harness.hostHome).sort(), hostBefore);
  assert.equal(readFileSync(installationPath, "utf8"), installationBefore);

  const again = await harness.http("/api/accounts/import-host", { method: "POST" });
  assert.equal(again.status, 200);
  const againBody = again.body as { alreadyImported: boolean; account: AccountBody["account"] };
  assert.equal(againBody.alreadyImported, true);
  assert.equal(againBody.account.id, importedBody.account.id);

  const deleted = await harness.http(`/api/accounts/${importedBody.account.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  const deletedBody = deleted.body as { ok: boolean; deleted: boolean; removedHome: boolean; preservedHostHome: boolean };
  assert.deepEqual(
    { ok: deletedBody.ok, deleted: deletedBody.deleted, removedHome: deletedBody.removedHome, preservedHostHome: deletedBody.preservedHostHome },
    { ok: true, deleted: true, removedHome: false, preservedHostHome: true },
  );
  assert.equal(existsSync(harness.hostHome), true);
  assert.equal(existsSync(join(harness.hostHome, "host-marker.txt")), true);
  assert.equal(readFileSync(installationPath, "utf8"), installationBefore);
  assert.deepEqual(readdirSync(harness.hostHome).sort(), hostBefore);
  assert.equal((await harness.http(`/api/accounts/${importedBody.account.id}`)).status, 404);
});
