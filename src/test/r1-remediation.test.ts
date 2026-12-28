import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acpSelectionFromPayload } from "../acp/selection.js";
import { INITIAL_AGY_STREAM_STATE, consumeAgyStreamLine } from "../core/openai-format.js";
import { computeConversationLookupKeys } from "../core/sticky.js";
import { resolveStickyCandidate } from "../server/chat-sticky.js";
import { SessionBridge } from "../server/session-bridge.js";
import { successStreamEvents } from "./fakes.js";
import { createTestHarness, seedAccount } from "./server-harness.js";

const ACP_CLI_PATH = fileURLToPath(new URL("../acp/cli.js", import.meta.url));
const SYSTEM = { role: "system", content: "Be concise." };
const TURN1 = [SYSTEM, { role: "user", content: "First question" }];
const TURN2 = [...TURN1, { role: "assistant", content: "First answer" }, { role: "user", content: "Second question" }];

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  if (pid === undefined) {
    throw new Error("spawn did not return a pid");
  }
  return pid;
}

function runAcpCli(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ACP_CLI_PATH, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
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
    child.on("error", (error: Error) => {
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code: number | null) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end("");
  });
}

async function startTempServer(
  handler: Parameters<typeof createServer>[1],
): Promise<{ readonly server: Server; readonly url: string; close(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("R1-F1: invalidated sticky lock cannot republish even when result returns a different conversationId", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    seedAccount(harness, "alpha");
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
    const ctx = harness.gateway.context;
    const originalRun = ctx.runner.runPrintStream.bind(ctx.runner);
    ctx.runner.runPrintStream = async (account, options) => {
      // Simulate account invalidation and quick re-enable while sticky Turn 2 is in flight.
      ctx.sessions.invalidateAccount(account.homePath.endsWith("alpha") ? "acc-alpha" : "");
      ctx.store.updateAccount("acc-alpha", { status: "ok" });
      const result = await originalRun(account, options);
      if (result.ok) {
        return { ...result, conversationId: "conv-new-after-invalidation" };
      }
      return result;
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
      assert.equal(ctx.sessions.getStats().size, 0, "invalidated sticky lock must not republish under a new conversationId");
    } finally {
      ctx.runner.runPrintStream = originalRun;
    }
  } finally {
    await harness.close();
  }
});

test("R1-F7: LRU eviction and TTL expiry invalidate in-flight sticky locks even after replacement", () => {
  const bridge = new SessionBridge({ maxEntries: 1, ttlMs: 1_000 });
  const base = {
    accountId: "acc-alpha",
    conversationId: "conv-1",
    model: "gemini-4-neon",
    effort: "high" as const,
    messageCount: 3,
    prefixRootHash: "root",
    fullPrefixHash: "prefix-1",
  };
  bridge.record("k1", base, 100);
  const entry = bridge.lookup(["k1"], 100);
  assert.notEqual(entry, null);
  const lock1 = bridge.tryAcquireSticky(["k1"], entry!, 100);
  assert.notEqual(lock1, null);

  // Evict conv-1 via LRU by inserting conv-2, then even re-record conv-1 with a new mapping.
  bridge.record("k2", { ...base, conversationId: "conv-2" }, 110);
  assert.equal(bridge.isLockValid(lock1!), false, "LRU eviction must invalidate in-flight lock");
  bridge.record("k1-new", { ...base, messageCount: 4, fullPrefixHash: "prefix-replaced" }, 120);
  assert.equal(
    bridge.recordWithLock(lock1!, "k1-stale", { ...base, messageCount: 5, fullPrefixHash: "stale" }, 130),
    false,
    "evicted lock must not republish even after replacement mapping exists",
  );
  bridge.releaseConversation("conv-1");

  // TTL expiry must also invalidate an in-flight lock.
  const ttlBridge = new SessionBridge({ maxEntries: 2, ttlMs: 100 });
  ttlBridge.record("kt1", base, 100);
  const ttlEntry = ttlBridge.lookup(["kt1"], 100);
  const ttlLock = ttlBridge.tryAcquireSticky(["kt1"], ttlEntry!, 100);
  assert.notEqual(ttlLock, null);
  // Trigger TTL expiration via lookup of another key past TTL.
  assert.equal(ttlBridge.lookup(["missing"], 500), null);
  assert.equal(ttlBridge.isLockValid(ttlLock!), false, "TTL expiry must invalidate in-flight lock");
  assert.equal(
    ttlBridge.recordWithLock(ttlLock!, "kt1-stale", { ...base, messageCount: 5, fullPrefixHash: "stale" }, 510),
    false,
  );
  ttlBridge.releaseConversation("conv-1");

  // R1-F2: generation tracking stays bounded across heavy eviction/expiry/account invalidation churn.
  const bounded = new SessionBridge({ maxEntries: 5, ttlMs: 100 });
  for (let i = 0; i < 200; i += 1) {
    bounded.record(`churn-${i}`, { ...base, accountId: `acc-${i}`, conversationId: `conv-${i}` }, i);
    bounded.invalidateAccount(`acc-${i}`);
  }
  const genStats = bounded.getGenerationStats();
  assert.equal(genStats.trackedConversations <= 5, true, `unbounded conv gens: ${genStats.trackedConversations}`);
  assert.equal(genStats.trackedAccounts <= 5, true, `unbounded account gens: ${genStats.trackedAccounts}`);
  assert.equal(genStats.inFlight, 0);
});

test("R1-F3: explicit auth/ToS error in result is preserved before malformed response/status validation", () => {
  const tosResult = consumeAgyStreamLine(
    INITIAL_AGY_STREAM_STATE,
    JSON.stringify({ event: "result", result: { status: "ERROR", response: 123, error: "TOS_VIOLATION" } }),
  );
  assert.equal(tosResult.progress, false);
  assert.equal(tosResult.state.hasResult, true);
  assert.equal(tosResult.state.rawErrorMessage?.includes("TOS_VIOLATION"), true, "ToS error must not be dropped");
  assert.equal(tosResult.signals.some((s) => s.kind === "error"), true);

  const authMissingStatus = consumeAgyStreamLine(
    INITIAL_AGY_STREAM_STATE,
    JSON.stringify({ event: "result", result: { response: { bad: true }, error: "401 login required" } }),
  );
  assert.equal(authMissingStatus.progress, false);
  assert.equal(authMissingStatus.state.hasResult, true);
  assert.equal(authMissingStatus.state.rawErrorMessage?.includes("401 login required"), true);
  assert.equal(authMissingStatus.signals.some((s) => s.kind === "error"), true);

  const priorErrThenMalformed = consumeAgyStreamLine(
    consumeAgyStreamLine(INITIAL_AGY_STREAM_STATE, JSON.stringify({ event: "error", error: { message: "transient" } })).state,
    JSON.stringify({ event: "result", result: { status: "ERROR", response: 99, error: "VALIDATION_REQUIRED" } }),
  );
  assert.equal(priorErrThenMalformed.progress, false);
  assert.equal(priorErrThenMalformed.state.rawErrorMessage?.includes("VALIDATION_REQUIRED"), true);
});

test("R1-F4: ACP client requires exact match with client-requested sessionId", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  const mismatchDaemon = await startTempServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        reserved: true,
        sessionId: "some-other-session-id",
        reason: "selected",
        account: { id: "acc-alpha", alias: "alpha", homePath: harness.accountsRoot, proxyUrl: null },
      }),
    );
  });
  try {
    seedAccount(harness, "alpha");
    const result = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      ...harness.fake.env,
      AGY_BIN: harness.fake.scriptPath,
      AGY_GATEWAY_URL: mismatchDaemon.url,
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
    });
    assert.equal(result.code, 1, "mismatched sessionId in reservation response must block launch");
    assert.equal(harness.fake.readCalls().length, 0);
  } finally {
    await mismatchDaemon.close();
    await harness.close();
  }
});

test("R1-F5: acpSelectionFromPayload rejects malformed proxy metadata instead of coercing to absent", () => {
  const validAccount = { id: "acc-1", alias: "a", homePath: "/tmp/h" };
  const invalidPayloads: readonly unknown[] = [
    { ok: true, account: { ...validAccount, proxyUrl: 123 } },
    { ok: true, account: { ...validAccount, proxyUrl: {} } },
    { ok: true, account: { ...validAccount, proxyUrl: "   " } },
    { ok: true, account: { ...validAccount, proxyUrl: null, hasProxyAuth: "true" } },
    { ok: true, account: { ...validAccount, proxyUrl: null, hasProxyAuth: null } },
    { ok: true, account: { ...validAccount, proxyUrl: null, hasProxyAuth: true } },
    { ok: true, account: { ...validAccount, proxyUrl: "", hasProxyAuth: true } },
  ];
  for (const payload of invalidPayloads) {
    assert.equal(acpSelectionFromPayload(payload), null, `must reject malformed proxy metadata: ${JSON.stringify(payload)}`);
  }
  assert.notEqual(acpSelectionFromPayload({ ok: true, account: { ...validAccount, proxyUrl: null } }), null);
  assert.notEqual(acpSelectionFromPayload({ ok: true, account: { ...validAccount, proxyUrl: null, hasProxyAuth: false } }), null);
  assert.notEqual(
    acpSelectionFromPayload({ ok: true, account: { ...validAccount, proxyUrl: "http://[REDACTED]@127.0.0.1:9999/", hasProxyAuth: true } }),
    null,
  );
});

test("R1-F6 & R1-F8: remote PID is never probed locally, and lease cleanup requires matching accountId", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    seedAccount(harness, "alpha");
    const dead = await deadPid();

    // Proxied/remote client sending a dead PID must keep its time-bounded lease instead of being pruned.
    const remoteStart = await harness.http("/api/router/select", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.10" },
      body: { interface: "acp", bucket: "gemini", sessionId: "remote-sess", pid: dead, reserve: true },
    });
    assert.equal(remoteStart.status, 200);
    const { tracker } = harness.gateway.context;
    assert.equal(tracker.sessionAccountIdOf("remote-sess"), "acc-alpha");
    assert.equal(tracker.total(), 0);
    const remoteTurn = await harness.http("/api/events/acp", {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.10" },
      body: { event: "turn_start", sessionId: "remote-sess", accountId: "acc-alpha", pid: dead },
    });
    assert.equal(remoteTurn.status, 202);
    assert.equal(harness.gateway.context.tracker.count("acc-alpha"), 1, "remote dead pid must not prune live lease");

    // Lease cleanup without accountId or with wrong accountId must be rejected.
    const releaseMissingAcc = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "session_release", sessionId: "remote-sess" },
    });
    assert.equal(releaseMissingAcc.status, 400);
    assert.equal(harness.gateway.context.tracker.count("acc-alpha"), 1);

    const endMissingAcc = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "session_end", sessionId: "remote-sess", exitCode: 0 },
    });
    assert.equal(endMissingAcc.status, 409);
    assert.equal(harness.gateway.context.tracker.count("acc-alpha"), 1);

    const releaseWrongAcc = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "session_release", sessionId: "remote-sess", accountId: "acc-other" },
    });
    assert.equal(releaseWrongAcc.status, 409);
    assert.equal(harness.gateway.context.tracker.count("acc-alpha"), 1);

    const releaseValid = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "session_release", sessionId: "remote-sess", accountId: "acc-alpha" },
    });
    assert.equal(releaseValid.status, 202);
    assert.equal(tracker.sessionSnapshot().size, 0);
    assert.equal(harness.gateway.context.tracker.count("acc-alpha"), 0);

    // Direct local loopback client keeps dead-PID pruning.
    const localStart = await harness.http("/api/router/select", {
      method: "POST",
      body: { interface: "acp", bucket: "gemini", sessionId: "local-dead", pid: dead, reserve: true },
    });
    assert.equal(localStart.status, 200);
    assert.equal(tracker.sessionSnapshot().size, 0);
    assert.equal(harness.gateway.context.tracker.count("acc-alpha"), 0, "local loopback dead pid still prunes");

    // Verify resolveStickyCandidate still exports keys cleanly.
    const settings = harness.gateway.context.store.getSettings();
    assert.equal(
      resolveStickyCandidate(
        harness.gateway.context.sessions,
        settings,
        { agyModel: "gemini-4-neon", effort: "high", messages: TURN2 },
        Date.now(),
      ),
      null,
    );
    assert.equal(computeConversationLookupKeys("gemini-4-neon", "high", TURN2).length, 1);
  } finally {
    await harness.close();
  }
});
