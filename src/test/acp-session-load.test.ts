import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isSafeConversationId } from "../acp/selection.js";
import { findSessionOwner } from "../server/acp-session-owner.js";
import { createTestHarness, seedAccount, type TestHarness } from "./server-harness.js";

const ACP_CLI_PATH = fileURLToPath(new URL("../acp/cli.js", import.meta.url));

const FAKE_RESUME_AGY = `#!/usr/bin/env node
const { appendFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const readline = require("node:readline");

const home = process.env.HOME;
const forceFileToken = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null;
const tracePath = process.env.TRACE_PATH;
const scenario = process.env.SCENARIO ?? "";
const rl = readline.createInterface({ input: process.stdin });

const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const record = (entry) => appendFileSync(tracePath, JSON.stringify({ home, forceFileToken, ...entry }) + "\\n");

let initialized = false;
let activeSessionId = null;

function hasSession(sessionId) {
  const root = join(home, ".gemini", "antigravity-cli");
  return (
    existsSync(join(root, "conversations", sessionId + ".db")) ||
    existsSync(join(root, "brain", sessionId)) ||
    existsSync(join(root, "annotations", sessionId + ".pbtxt"))
  );
}

rl.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  record({ id, method, params });
  if (method === "initialize") {
    initialized = true;
    return send({ id, result: { protocolVersion: params?.protocolVersion ?? 1 } });
  }
  if (method === "session/new") {
    activeSessionId = "new-" + require("node:path").basename(home);
    return send({
      id,
      result: {
        sessionId: activeSessionId,
        models: { currentModelId: "gemini-4-neon", availableModels: [{ modelId: "gemini-4-neon" }] },
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon" }],
          },
        ],
      },
    });
  }
  if (method === "session/load") {
    if (scenario === "require-init" && !initialized) {
      return send({ id, error: { code: -32000, message: "Not initialized" } });
    }
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string" || !hasSession(sessionId)) {
      return send({ id, error: { code: -32002, message: "Session not found: " + String(sessionId) } });
    }
    activeSessionId = sessionId;
    return send({
      id,
      result: {
        models: { currentModelId: "gemini-4-neon", availableModels: [{ modelId: "gemini-4-neon" }] },
        modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon" }],
          },
        ],
      },
    });
  }
  if (method === "session/prompt") {
    if (params?.sessionId !== activeSessionId) {
      return send({ id, error: { code: -32002, message: "Session not found: " + String(params?.sessionId) } });
    }
    if (scenario === "failover-after-load" && home.endsWith("/beta")) {
      return send({ id, error: { code: 429, message: "429 quota exhausted" } });
    }
    send({
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from:" + home } },
      },
    });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  return send({ id, result: {} });
});
`;

interface TraceEntry {
  readonly home: string;
  readonly forceFileToken: string | null;
  readonly id?: number | string;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface RpcFrame {
  readonly id?: number;
  readonly method?: string;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
  readonly params?: { readonly sessionId?: string; readonly update?: { readonly content?: { readonly text?: string } } };
}

function writeConversationDb(homePath: string, sessionId: string, mtimeSec?: number): string {
  const dir = join(homePath, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.db`);
  writeFileSync(filePath, "sqlite-fixture");
  if (mtimeSec !== undefined) {
    utimesSync(filePath, mtimeSec, mtimeSec);
  }
  return filePath;
}

function seedHostAccount(harness: TestHarness, alias = "host", id = "acc-host") {
  const alpha = harness.gateway.context.store.getAccount("acc-alpha")!;
  return harness.gateway.context.store.addAccount({
    id,
    alias,
    mode: "host",
    homePath: harness.hostHome,
    proxyUrl: null,
    status: "ok",
    statusReason: null,
    quota: alpha.quota,
    createdAt: new Date(Date.now() + 10_000).toISOString(),
  });
}

async function spawnResumeClient(
  t: TestContext,
  harness: TestHarness,
  options: { readonly args?: readonly string[]; readonly scenario?: string } = {},
) {
  const binary = join(harness.root, "fake-resume-agy.cjs");
  const tracePath = join(harness.root, "resume-trace.ndjson");
  writeFileSync(binary, FAKE_RESUME_AGY, { mode: 0o755 });
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: harness.hostHome,
    AGY_GATEWAY_HOME: harness.gatewayHome,
    AGY_GATEWAY_URL: harness.baseUrl,
    AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
    AGY_BIN: binary,
    TRACE_PATH: tracePath,
    SCENARIO: options.scenario ?? "require-init",
  };
  delete childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  const child = spawn(process.execPath, [ACP_CLI_PATH, ...(options.args ?? [])], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    child.kill("SIGTERM");
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const updates: RpcFrame[] = [];

  async function request(id: number, method: string, params: Record<string, unknown>): Promise<RpcFrame> {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const next = await lines.next();
      assert.ok(!next.done, `unexpected exit before ${method}; stderr=${stderr}`);
      const frame = JSON.parse(next.value) as RpcFrame;
      if (frame.id !== undefined) {
        assert.equal(frame.id, id);
        return frame;
      }
      updates.push(frame);
    }
  }

  async function finish(expectedCode = 0): Promise<void> {
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, expectedCode, stderr);
  }

  const trace = (): TraceEntry[] =>
    readFileSync(tracePath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TraceEntry);

  return { child, request, finish, trace, updates, getStderr: () => stderr };
}

test("isSafeConversationId and findSessionOwner resolve host/isolated DBs, prefer primary DB, and reject traversal/symlinks", async (t) => {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  const host = seedHostAccount(harness);
  const alpha = harness.gateway.context.store.getAccount("acc-alpha")!;
  const beta = harness.gateway.context.store.getAccount("acc-beta")!;
  const accounts = [alpha, beta, host];
  const now = Date.now();

  assert.equal(isSafeConversationId("9e9673fc-abe2-470e-a518-3c5f729b20e8"), true);
  assert.equal(isSafeConversationId("sess_1:a.b"), true);
  for (const bad of ["", ".", "..", "../escape", "a/b", "a\\b", "a..b", "x".repeat(129), "bad id"]) {
    assert.equal(isSafeConversationId(bad), false, `expected ${JSON.stringify(bad)} to be rejected`);
  }

  const hostSession = "9e9673fc-abe2-470e-a518-3c5f729b20e8";
  writeConversationDb(host.homePath, hostSession);
  assert.equal(findSessionOwner(accounts, hostSession, "gemini", now)?.id, host.id);

  // Primary .db beats secondary brain/annotations in another account.
  const isoSession = "11ad5d82-abca-4b26-8fec-e95928354ac3";
  mkdirSync(join(alpha.homePath, ".gemini", "antigravity-cli", "brain", isoSession), { recursive: true });
  writeConversationDb(beta.homePath, isoSession);
  assert.equal(findSessionOwner(accounts, isoSession, "gemini", now)?.id, beta.id);

  // Secondary brain/annotations fallback when no .db exists anywhere.
  const brainOnly = "brain-only-session";
  mkdirSync(join(beta.homePath, ".gemini", "antigravity-cli", "brain", brainOnly), { recursive: true });
  assert.equal(findSessionOwner(accounts, brainOnly, "gemini", now)?.id, beta.id);

  // Duplicate .db tie-breaks by most recent mtime including -wal file.
  const dupSession = "duplicate-session";
  writeConversationDb(alpha.homePath, dupSession, 1_700_000_000);
  const betaDb = writeConversationDb(beta.homePath, dupSession, 1_699_999_000);
  assert.equal(findSessionOwner(accounts, dupSession, "gemini", now)?.id, alpha.id);
  const walPath = `${betaDb}-wal`;
  writeFileSync(walPath, "wal-bytes");
  utimesSync(walPath, 1_700_000_500, 1_700_000_500);
  assert.equal(findSessionOwner(accounts, dupSession, "gemini", now)?.id, beta.id);

  // Symlinked DB is ignored.
  const symlinkSession = "symlink-session";
  const targetFile = join(harness.root, "outside.db");
  writeFileSync(targetFile, "outside");
  mkdirSync(join(alpha.homePath, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
  symlinkSync(targetFile, join(alpha.homePath, ".gemini", "antigravity-cli", "conversations", `${symlinkSession}.db`));
  assert.equal(findSessionOwner(accounts, symlinkSession, "gemini", now), null);
});

test("POST /api/router/select with resumeSessionId handles owner, alreadySelected, missing, disabled, cooldown, and invalid IDs", async (t) => {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  const host = seedHostAccount(harness);
  const beta = harness.gateway.context.store.getAccount("acc-beta")!;

  const hostSess = "9e9673fc-abe2-470e-a518-3c5f729b20e8";
  const betaSess = "11ad5d82-abca-4b26-8fec-e95928354ac3";
  writeConversationDb(host.homePath, hostSess);
  writeConversationDb(beta.homePath, betaSess);

  // Different owning account reserves lease atomically.
  const switched = await harness.http("/api/router/select", {
    method: "POST",
    body: {
      interface: "acp",
      bucket: "auto",
      sessionId: "lease-host-1",
      reserve: true,
      resumeSessionId: hostSess,
      currentAccountId: "acc-alpha",
    },
  });
  assert.equal(switched.status, 200);
  const switchedBody = switched.body as { ok: boolean; reason: string; reserved?: boolean; sessionId?: string; account: { id: string; mode: string } };
  assert.equal(switchedBody.ok, true);
  assert.equal(switchedBody.reason, "session_owner");
  assert.equal(switchedBody.reserved, true);
  assert.equal(switchedBody.sessionId, "lease-host-1");
  assert.equal(switchedBody.account.id, host.id);
  assert.equal(switchedBody.account.mode, "host");
  await harness.http("/api/events/acp", {
    method: "POST",
    body: { event: "session_release", sessionId: "lease-host-1", accountId: host.id },
  });

  // Same owning account returns alreadySelected without creating a duplicate lease.
  const same = await harness.http("/api/router/select", {
    method: "POST",
    body: {
      interface: "acp",
      bucket: "auto",
      sessionId: "lease-unused",
      reserve: true,
      resumeSessionId: hostSess,
      currentAccountId: host.id,
    },
  });
  assert.equal(same.status, 200);
  const sameBody = same.body as { ok: boolean; alreadySelected?: boolean; reserved?: boolean; reason: string };
  assert.equal(sameBody.ok, true);
  assert.equal(sameBody.alreadySelected, true);
  assert.equal(sameBody.reserved, undefined);
  assert.equal(sameBody.reason, "session_owner_current");
  assert.equal(harness.gateway.context.tracker.sessionSnapshot().size, 0);

  // Missing session returns session_not_found.
  const missing = await harness.http("/api/router/select", {
    method: "POST",
    body: { interface: "acp", bucket: "auto", sessionId: "lease-miss", reserve: true, resumeSessionId: "no-such-session" },
  });
  assert.equal(missing.status, 200);
  assert.equal((missing.body as { ok: boolean; reason: string }).ok, false);
  assert.equal((missing.body as { reason: string }).reason, "session_not_found");

  // Disabled owning account returns owner_ineligible.
  harness.gateway.context.store.updateAccount(beta.id, { status: "disabled", statusReason: "Disabled by user." });
  const disabled = await harness.http("/api/router/select", {
    method: "POST",
    body: { interface: "acp", bucket: "auto", sessionId: "lease-dis", reserve: true, resumeSessionId: betaSess },
  });
  assert.equal(disabled.status, 200);
  const disabledBody = disabled.body as { ok: boolean; reason: string; detail: string };
  assert.equal(disabledBody.ok, false);
  assert.equal(disabledBody.reason, "owner_ineligible");
  assert.match(disabledBody.detail, /beta.*disabled/i);

  // Cooling-down owning account returns owner_cooling_down with retryAfterMs.
  harness.gateway.context.store.updateAccount(beta.id, {
    status: "ok",
    statusReason: null,
    cooldownUntil: new Date(Date.now() + 120_000).toISOString(),
  });
  const cooling = await harness.http("/api/router/select", {
    method: "POST",
    body: { interface: "acp", bucket: "auto", sessionId: "lease-cool", reserve: true, resumeSessionId: betaSess },
  });
  assert.equal(cooling.status, 200);
  const coolingBody = cooling.body as { ok: boolean; reason: string; retryAfterMs: number | null; detail: string };
  assert.equal(coolingBody.ok, false);
  assert.equal(coolingBody.reason, "owner_cooling_down");
  assert.ok(coolingBody.retryAfterMs !== null && coolingBody.retryAfterMs > 0);
  assert.match(coolingBody.detail, /beta.*cooling down/i);

  // Invalid resumeSessionId or currentAccountId returns HTTP 400.
  assert.equal(
    (await harness.http("/api/router/select", { method: "POST", body: { interface: "acp", resumeSessionId: "../etc/passwd" } })).status,
    400,
  );
  assert.equal(
    (await harness.http("/api/router/select", { method: "POST", body: { interface: "acp", currentAccountId: "  " } })).status,
    400,
  );
});

test("ACP E2E: session/load switches from isolated startup account to host owning account and replays initialize", { timeout: 10000 }, async (t) => {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  const host = seedHostAccount(harness);
  const sessionId = "9e9673fc-abe2-470e-a518-3c5f729b20e8";
  writeConversationDb(host.homePath, sessionId);

  const client = await spawnResumeClient(t, harness);
  const initResp = await client.request(1, "initialize", { protocolVersion: 1, clientInfo: { name: "paseo", version: "1.0" } });
  assert.equal(initResp.error, undefined);

  const loadResp = await client.request(2, "session/load", { sessionId, cwd: "/tmp", mcpServers: [] });
  assert.equal(loadResp.error, undefined);
  assert.equal(Object.hasOwn(loadResp.result ?? {}, "models"), false);

  const promptResp = await client.request(3, "session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "resume check" }],
  });
  assert.equal(promptResp.result?.stopReason, "end_turn");
  assert.equal(client.updates.at(-1)?.params?.update?.content?.text, `from:${harness.hostHome}`);

  await client.finish(0);

  const calls = client.trace();
  const alphaCalls = calls.filter((c) => c.home.endsWith("/alpha"));
  const hostCalls = calls.filter((c) => c.home === harness.hostHome);
  assert.deepEqual(alphaCalls.map((c) => c.method), ["initialize"]);
  assert.equal(alphaCalls[0].forceFileToken, "1");
  assert.deepEqual(hostCalls.map((c) => c.method), ["initialize", "session/load", "session/prompt"]);
  assert.equal(hostCalls[0].forceFileToken, null);
  assert.deepEqual(hostCalls[0].params, { protocolVersion: 1, clientInfo: { name: "paseo", version: "1.0" } });

  // Speculative alpha child was released cleanly without logging a bogus error row.
  const logs = ((await harness.http("/api/logs?interface=acp")).body as { logs: Array<{ accountId: string; status: string }> }).logs;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].accountId, host.id);
  assert.equal(logs[0].status, "success");
  assert.equal(harness.gateway.context.tracker.sessionSnapshot().size, 0);
});

test("ACP E2E: session/load switches to isolated owning account and preserves mid-session failover", { timeout: 10000 }, async (t) => {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  seedAccount(harness, "gamma");
  const beta = harness.gateway.context.store.getAccount("acc-beta")!;
  const sessionId = "11ad5d82-abca-4b26-8fec-e95928354ac3";
  writeConversationDb(beta.homePath, sessionId);

  const client = await spawnResumeClient(t, harness, { scenario: "failover-after-load" });
  await client.request(1, "initialize", { protocolVersion: 1 });
  const loadResp = await client.request(2, "session/load", { sessionId, cwd: "/tmp", mcpServers: [] });
  assert.equal(loadResp.error, undefined);

  // Prompt on beta triggers 429 -> should transparently fail over to another account while keeping virtual sessionId.
  const promptResp = await client.request(3, "session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "after load" }],
  });
  assert.equal(promptResp.result?.stopReason, "end_turn");
  const lastUpdate = client.updates.at(-1);
  assert.equal(lastUpdate?.params?.sessionId, sessionId);
  assert.notEqual(lastUpdate?.params?.update?.content?.text, `from:${beta.homePath}`);
  assert.ok(harness.gateway.context.store.getAccount("acc-beta")?.cooldownUntil);

  await client.finish(0);
  assert.equal(harness.gateway.context.tracker.sessionSnapshot().size, 0);
});

test("ACP E2E: session/load stays on current account when already owned and forwards missing sessions verbatim", { timeout: 10000 }, async (t) => {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  const alpha = harness.gateway.context.store.getAccount("acc-alpha")!;
  const alphaSession = "alpha-owned-session";
  writeConversationDb(alpha.homePath, alphaSession);

  const client = await spawnResumeClient(t, harness);
  await client.request(1, "initialize", { protocolVersion: 1 });
  const missingResp = await client.request(2, "session/load", { sessionId: "does-not-exist", cwd: "/tmp", mcpServers: [] });
  assert.equal(missingResp.error?.code, -32002);
  assert.match(missingResp.error?.message ?? "", /Session not found: does-not-exist/);

  const okResp = await client.request(3, "session/load", { sessionId: alphaSession, cwd: "/tmp", mcpServers: [] });
  assert.equal(okResp.error, undefined);

  await client.finish(0);

  const calls = client.trace();
  assert.equal(calls.filter((c) => c.method === "initialize").length, 1);
  assert.ok(calls.every((c) => c.home === alpha.homePath));
});

test("ACP E2E: session/load reports clear diagnostics when owning account is disabled or cooling down without killing proxy", { timeout: 10000 }, async (t) => {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  const beta = harness.gateway.context.store.getAccount("acc-beta")!;
  const betaSession = "beta-unavailable-session";
  writeConversationDb(beta.homePath, betaSession);

  harness.gateway.context.store.updateAccount(beta.id, { status: "disabled", statusReason: "Disabled by user." });
  const client = await spawnResumeClient(t, harness);
  await client.request(1, "initialize", { protocolVersion: 1 });

  const disabledResp = await client.request(2, "session/load", { sessionId: betaSession, cwd: "/tmp", mcpServers: [] });
  assert.ok(disabledResp.error);
  assert.match(disabledResp.error.message, /beta.*disabled/i);

  harness.gateway.context.store.updateAccount(beta.id, {
    status: "ok",
    statusReason: null,
    cooldownUntil: new Date(Date.now() + 90_000).toISOString(),
  });
  const coolingResp = await client.request(3, "session/load", { sessionId: betaSession, cwd: "/tmp", mcpServers: [] });
  assert.ok(coolingResp.error);
  assert.match(coolingResp.error.message, /beta.*cooling down.*Retry after/i);

  // Proxy remains healthy and can still start a new session on alpha.
  const newResp = await client.request(4, "session/new", { cwd: "/tmp", mcpServers: [] });
  assert.equal(newResp.error, undefined);
  assert.equal(newResp.result?.sessionId, "new-alpha");

  await client.finish(0);
  assert.equal(client.trace().some((c) => c.home === beta.homePath), false);
});

for (const flag of ["--no-failover", "--legacy-models"] as const) {
  test(`ACP E2E: ${flag} routes session/load to owning account and preserves flag semantics`, { timeout: 10000 }, async (t) => {
    const harness = await createTestHarness();
    t.after(() => harness.close());
    const beta = harness.gateway.context.store.getAccount("acc-beta")!;
    const sessionId = "flag-preserved-session";
    writeConversationDb(beta.homePath, sessionId);

    const client = await spawnResumeClient(t, harness, { args: [flag], scenario: "failover-after-load" });
    await client.request(1, "initialize", { protocolVersion: 1 });
    const loadResp = await client.request(2, "session/load", { sessionId, cwd: "/tmp", mcpServers: [] });
    assert.equal(loadResp.error, undefined);
    assert.equal(Object.hasOwn(loadResp.result ?? {}, "models"), flag === "--legacy-models");

    // 429 on beta must NOT fail over when --no-failover or --legacy-models is set.
    const promptResp = await client.request(3, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "no failover check" }],
    });
    assert.equal(promptResp.error?.code, 429);

    await client.finish(0);
    const betaCalls = client.trace().filter((c) => c.home === beta.homePath);
    assert.deepEqual(betaCalls.map((c) => c.method), ["initialize", "session/load", "session/prompt"]);
  });
}

test("ACP E2E: pipelined initialize + session/load + session/prompt with immediate stdin EOF completes cleanly", { timeout: 10000 }, async (t) => {
  const harness = await createTestHarness();
  t.after(() => harness.close());
  const beta = harness.gateway.context.store.getAccount("acc-beta")!;
  const sessionId = "pipelined-resume-session";
  writeConversationDb(beta.homePath, sessionId);

  const binary = join(harness.root, "fake-pipeline-agy.cjs");
  const tracePath = join(harness.root, "pipeline-trace.ndjson");
  writeFileSync(binary, FAKE_RESUME_AGY, { mode: 0o755 });

  const child = spawn(process.execPath, [ACP_CLI_PATH], {
    env: {
      ...process.env,
      HOME: harness.hostHome,
      AGY_GATEWAY_HOME: harness.gatewayHome,
      AGY_GATEWAY_URL: harness.baseUrl,
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
      AGY_BIN: binary,
      TRACE_PATH: tracePath,
      SCENARIO: "require-init",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const payload = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId, cwd: "/tmp", mcpServers: [] } }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "hi" }] } }),
  ].join("\n") + "\n";
  child.stdin.end(payload);

  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr);

  const frames = stdout.trim().split("\n").map((line) => JSON.parse(line) as RpcFrame);
  const byId = new Map(frames.filter((f) => f.id !== undefined).map((f) => [f.id, f]));
  assert.equal(byId.get(1)?.error, undefined);
  assert.equal(byId.get(2)?.error, undefined);
  assert.equal(byId.get(3)?.result?.stopReason, "end_turn");
  assert.equal(
    frames.some((f) => f.params?.update?.content?.text === `from:${beta.homePath}`),
    true,
  );
  assert.equal(harness.gateway.context.tracker.sessionSnapshot().size, 0);
});
