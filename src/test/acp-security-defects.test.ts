import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildIsolatedEnv } from "../cli/agy-env.js";
import { AgyRunner } from "../cli/agy-runner.js";
import { redactSecrets } from "../core/redact.js";
import { successStreamEvents } from "./fakes.js";
import type { ErrorEntry } from "./chat-helpers.js";
import { createTestHarness, seedAccount } from "./server-harness.js";

const ACP_CLI_PATH = fileURLToPath(new URL("../acp/cli.js", import.meta.url));

interface CliRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runAcpCli(args: readonly string[], env: NodeJS.ProcessEnv, stdinText = ""): Promise<CliRunResult> {
  return new Promise<CliRunResult>((resolve) => {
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
    child.stdin.end(stdinText);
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

async function closedLoopbackUrl(): Promise<string> {
  const temp = await startTempServer((_req, res) => res.end());
  const url = temp.url;
  await temp.close();
  return url;
}

test("D4: active ACP turn shares /v1 limit, cleans up on ENOENT, and never fails open", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    seedAccount(harness, "alpha");
    await harness.http("/api/settings", { method: "PATCH", body: { maxConcurrentPerAccount: 1 } });
    harness.configure({
      alpha: { autoAuth: true, print: { delayMs: 80, events: successStreamEvents(["chat won"]) } },
    });

    const [sel1, sel2] = await Promise.all([
      harness.http("/api/router/select", {
        method: "POST",
        body: { interface: "acp", bucket: "gemini", sessionId: "acp-race-1", pid: process.pid, reserve: true },
      }),
      harness.http("/api/router/select", {
        method: "POST",
        body: { interface: "acp", bucket: "gemini", sessionId: "acp-race-2", pid: process.pid, reserve: true },
      }),
    ]);
    type SelectRes = { ok: boolean; sessionId?: string; reserved?: boolean; reason?: string };
    const bodies = [sel1.body as SelectRes, sel2.body as SelectRes];
    assert.ok(bodies.every(entry => entry.ok && entry.reserved));
    const { tracker } = harness.gateway.context;
    assert.equal(tracker.total(), 0);
    const started = await harness.http("/api/events/acp", {
      method: "POST",
      body: { event: "turn_start", sessionId: bodies[0].sessionId, accountId: "acc-alpha" },
    });
    assert.equal(started.status, 202);

    const chatBlocked = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "blocked by acp" }] },
    });
    assert.equal(chatBlocked.status, 429);
    assert.equal((chatBlocked.body as ErrorEntry).error.code, "all_at_capacity");

    for (const { sessionId } of bodies) {
      const released = await harness.http("/api/events/acp", {
        method: "POST",
        body: { event: "session_release", sessionId, accountId: "acc-alpha" },
      });
      assert.equal(released.status, 202);
    }
    assert.equal(tracker.sessionSnapshot().size, 0);
    assert.equal(harness.gateway.context.tracker.total(), 0);
    assert.equal(((await harness.http("/api/logs?interface=acp")).body as { logs: unknown[] }).logs.length, 0);

    const enoentRes = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      ...harness.fake.env,
      AGY_BIN: join(harness.root, "does-not-exist"),
      HOME: harness.hostHome,
      AGY_GATEWAY_HOME: harness.gatewayHome,
      AGY_GATEWAY_URL: harness.baseUrl,
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
    });
    assert.equal(enoentRes.code, 1);
    assert.equal(tracker.sessionSnapshot().size, 0);
    assert.equal(harness.gateway.context.tracker.total(), 0, "ENOENT must release reserved ACP slot");
    assert.equal(((await harness.http("/api/logs?interface=acp")).body as { logs: unknown[] }).logs.length, 0);

    const brokenDaemon = await startTempServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          reason: "selected",
          account: { id: "acc-alpha", alias: "alpha", homePath: harness.accountsRoot, proxyUrl: null },
        }),
      );
    });
    try {
      const brokenRes = await runAcpCli(["--bucket", "gemini"], {
        ...process.env,
        ...harness.fake.env,
        AGY_BIN: harness.fake.scriptPath,
        AGY_GATEWAY_URL: brokenDaemon.url,
        AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
      });
      assert.equal(brokenRes.code, 1, "unreserved daemon response must block launch");
      assert.equal(harness.fake.readCalls().length, 0);
    } finally {
      await brokenDaemon.close();
    }
  } finally {
    await harness.close();
  }
});

test("D5 & D6: proxy failure blocks launch, Bearer auth enforced, no redirects/401/offline auth fallback, clean child env", async () => {
  const token = "super-secret-gateway-bearer-token-987654";
  const harness = await createTestHarness({ seedDefaultAccounts: false, authToken: token });
  const targetHits: string[] = [];
  const redirectTarget = await startTempServer((req, res) => {
    targetHits.push(`${req.method ?? "GET"} ${req.url ?? "/"} auth=${Boolean(req.headers.authorization)}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, reason: "no_accounts" }));
  });
  const redirector = await startTempServer((_req, res) => {
    res.writeHead(307, { location: `${redirectTarget.url}/stolen` });
    res.end();
  });
  const envCheckDir = mkdtempSync(join(tmpdir(), "agy-d6-env-"));
  const envCheckBin = join(envCheckDir, "agy");
  writeFileSync(
    envCheckBin,
    [
      "#!/usr/bin/env node",
      "const hasToken = Object.keys(process.env).some((k) => k.toUpperCase().startsWith('AGY_GATEWAY_'));",
      "process.stderr.write('CHILD_HAS_GATEWAY_ENV=' + hasToken + '\\n');",
      "process.exit(0);",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(envCheckBin, 0o755);
  try {
    seedAccount(harness, "alpha");
    assert.equal((await harness.http("/v1/models")).status, 401);
    assert.equal((await harness.http("/v1/models", { headers: { authorization: `Bearer ${token}` } })).status, 200);

    const isolated = buildIsolatedEnv(
      { homePath: join(envCheckDir, "h"), proxyUrl: null },
      {
        PATH: "/usr/bin:/bin",
        AGY_GATEWAY_AUTH_TOKEN: token,
        agy_gateway_auth_token: token,
        AGY_GATEWAY_DB_PATH: "/tmp/x.db",
        SAFE_VAR: "ok",
      },
    );
    assert.equal("AGY_GATEWAY_AUTH_TOKEN" in isolated, false);
    assert.equal("agy_gateway_auth_token" in isolated, false);
    assert.equal("AGY_GATEWAY_DB_PATH" in isolated, false);
    assert.equal(isolated.SAFE_VAR, "ok");

    const redacted = redactSecrets(`AGY_GATEWAY_AUTH_TOKEN=${token}`);
    assert.equal(redacted.includes(token), false);
    assert.equal(redacted.includes("[REDACTED]"), true);

    const okRun = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      AGY_BIN: envCheckBin,
      HOME: harness.hostHome,
      AGY_GATEWAY_HOME: harness.gatewayHome,
      AGY_GATEWAY_URL: harness.baseUrl,
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
      AGY_GATEWAY_AUTH_TOKEN: token,
    });
    assert.equal(okRun.code, 0, okRun.stderr);
    assert.match(okRun.stderr, /CHILD_HAS_GATEWAY_ENV=false/);
    assert.equal(okRun.stderr.includes(token), false);
    assert.equal(okRun.stdout.includes(token), false);
    assert.equal(harness.gateway.context.tracker.total(), 0);

    const wrongAuthRun = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      AGY_BIN: envCheckBin,
      HOME: harness.hostHome,
      AGY_GATEWAY_HOME: harness.gatewayHome,
      AGY_GATEWAY_URL: harness.baseUrl,
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
      AGY_GATEWAY_AUTH_TOKEN: "wrong-token-value",
    });
    assert.equal(wrongAuthRun.code, 1);
    assert.equal(wrongAuthRun.stderr.includes("CHILD_HAS_GATEWAY_ENV"), false);
    assert.equal(wrongAuthRun.stderr.includes("wrong-token-value"), false);
    assert.match(wrongAuthRun.stderr, /401|auth/i);

    const offlineAuthRun = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      AGY_BIN: envCheckBin,
      AGY_GATEWAY_URL: await closedLoopbackUrl(),
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
      AGY_GATEWAY_AUTH_TOKEN: token,
    });
    assert.equal(offlineAuthRun.code, 1, "authenticated ACP must fail closed when daemon is offline");
    assert.equal(offlineAuthRun.stderr.includes("CHILD_HAS_GATEWAY_ENV"), false);

    const redirectRun = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      AGY_BIN: envCheckBin,
      AGY_GATEWAY_URL: redirector.url,
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
      AGY_GATEWAY_AUTH_TOKEN: token,
    });
    assert.equal(redirectRun.code, 1);
    assert.equal(targetHits.length, 0);
    assert.equal(redirectRun.stderr.includes(token), false);

    const remoteHttpRun = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      AGY_BIN: envCheckBin,
      AGY_GATEWAY_URL: "http://remote.invalid:2466",
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
      AGY_GATEWAY_AUTH_TOKEN: token,
    });
    assert.equal(remoteHttpRun.code, 1);
    assert.match(remoteHttpRun.stderr, /plaintext|loopback|http/i);
    assert.equal(remoteHttpRun.stderr.includes(token), false);

    const patched = await harness.http("/api/accounts/acc-alpha", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}` },
      body: { proxyUrl: "http://alice:proxysecret@127.0.0.1:9999" },
    });
    assert.equal(patched.status, 200);
    const missingDbRun = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      AGY_BIN: envCheckBin,
      HOME: harness.hostHome,
      AGY_GATEWAY_HOME: harness.gatewayHome,
      AGY_GATEWAY_URL: harness.baseUrl,
      AGY_GATEWAY_DB_PATH: join(envCheckDir, "missing-state.db"),
      AGY_GATEWAY_AUTH_TOKEN: token,
    });
    assert.equal(missingDbRun.code, 1);
    assert.equal(missingDbRun.stderr.includes("CHILD_HAS_GATEWAY_ENV"), false);
    assert.equal(missingDbRun.stderr.includes("proxysecret"), false);
    assert.equal(harness.gateway.context.tracker.total(), 0);

    const otherHarness = await createTestHarness({ seedDefaultAccounts: false });
    try {
      seedAccount(otherHarness, "alpha");
      await otherHarness.http("/api/accounts/acc-alpha", {
        method: "PATCH",
        body: { proxyUrl: "http://other:wrongpass@127.0.0.1:8888" },
      });
      const mismatchRun = await runAcpCli(["--bucket", "gemini"], {
        ...process.env,
        AGY_BIN: envCheckBin,
        HOME: harness.hostHome,
        AGY_GATEWAY_HOME: harness.gatewayHome,
        AGY_GATEWAY_URL: harness.baseUrl,
        AGY_GATEWAY_DB_PATH: join(otherHarness.gatewayHome, "state.db"),
        AGY_GATEWAY_AUTH_TOKEN: token,
      });
      assert.equal(mismatchRun.code, 1);
      assert.equal(mismatchRun.stderr.includes("CHILD_HAS_GATEWAY_ENV"), false);
      assert.equal(mismatchRun.stderr.includes("wrongpass"), false);
      assert.equal(harness.gateway.context.tracker.total(), 0);
    } finally {
      await otherHarness.close();
    }

    const corruptDbPath = join(envCheckDir, "corrupt.db");
    writeFileSync(corruptDbPath, "not a sqlite database");
    const corruptRun = await runAcpCli(["--bucket", "gemini"], {
      ...process.env,
      AGY_BIN: envCheckBin,
      HOME: harness.hostHome,
      AGY_GATEWAY_HOME: harness.gatewayHome,
      AGY_GATEWAY_URL: harness.baseUrl,
      AGY_GATEWAY_DB_PATH: corruptDbPath,
      AGY_GATEWAY_AUTH_TOKEN: token,
    });
    assert.equal(corruptRun.code, 1);
    assert.equal(corruptRun.stderr.includes("CHILD_HAS_GATEWAY_ENV"), false);
    assert.equal(harness.gateway.context.tracker.total(), 0);

    const printProbeBin = join(envCheckDir, "agy-print-probe");
    writeFileSync(
      printProbeBin,
      [
        "#!/usr/bin/env node",
        "const leaked = Object.keys(process.env).filter((k) => {",
        "  const u = k.toUpperCase();",
        "  return u.startsWith('AGY_GATEWAY_') || u === 'AGY_AUTH_TOKEN' || u === 'AUTHORIZATION';",
        "});",
        "const text = leaked.length === 0 ? 'CLEAN_ENV' : 'LEAKED:' + leaked.join(',');",
        "process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'c-env' }) + '\\n');",
        "process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text } }) + '\\n');",
        "process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } }) + '\\n');",
        "process.exit(0);",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(printProbeBin, 0o755);
    const probeRunner = new AgyRunner({
      binary: printProbeBin,
      hostHome: harness.hostHome,
      accountsRoot: harness.accountsRoot,
      sandboxCwd: join(harness.gatewayHome, "sandbox-cwd"),
      baseEnv: { ...process.env, AGY_GATEWAY_AUTH_TOKEN: token, AGY_AUTH_TOKEN: token, AUTHORIZATION: `Bearer ${token}` },
    });
    const printEnvResult = await probeRunner.runPrintStream(
      { homePath: harness.gateway.context.store.getAccount("acc-alpha")!.homePath, proxyUrl: null },
      { model: "gemini-4-neon", prompt: "env check" },
    );
    assert.equal(printEnvResult.ok, true);
    if (printEnvResult.ok) {
      assert.equal(printEnvResult.text, "CLEAN_ENV");
    }
    const logsResp = await harness.http("/api/logs?limit=50", { headers: { authorization: `Bearer ${token}` } });
    assert.equal(logsResp.text.includes(token), false);
    assert.equal(logsResp.text.includes("proxysecret"), false);
  } finally {
    await redirector.close();
    await redirectTarget.close();
    await harness.close();
    rmSync(envCheckDir, { recursive: true, force: true });
  }
});
