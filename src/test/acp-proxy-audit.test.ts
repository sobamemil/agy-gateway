import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness } from "./server-harness.js";

const ACP_CLI_PATH = fileURLToPath(new URL("../acp/cli.js", import.meta.url));

function runAcpCli(args: readonly string[], env: NodeJS.ProcessEnv, stdinText: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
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
    child.stdin.end(stdinText);
  });
}

test("B9: router select masks proxy credentials while ACP CLI spawns agy with the raw DB proxyUrl", async () => {
  const harness = await createTestHarness();
  try {
    const rawProxy = "http://alice:supersecret@127.0.0.1:9999";
    const maskedProxy = "http://[REDACTED]@127.0.0.1:9999/";
    const patched = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { proxyUrl: rawProxy } });
    assert.equal(patched.status, 200);
    const selected = await harness.http("/api/router/select?interface=acp&bucket=gemini");
    assert.equal(selected.status, 200);
    const body = selected.body as { ok: boolean; account: { proxyUrl: string | null } };
    assert.equal(body.ok, true);
    assert.equal(body.account.proxyUrl, maskedProxy);
    assert.equal(selected.text.includes("supersecret"), false);
    assert.equal(selected.text.includes("alice"), false);

    writeFileSync(join(harness.hostHome, ".gitconfig"), "fixture");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...harness.fake.env,
      AGY_BIN: harness.fake.scriptPath,
      HOME: harness.hostHome,
      AGY_GATEWAY_HOME: harness.gatewayHome,
      AGY_GATEWAY_URL: harness.baseUrl,
      AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
    };
    const payload = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n';
    const result = await runAcpCli(["--bucket", "gemini"], env, payload);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, payload);
    assert.ok(lstatSync(join(harness.accountsRoot, "alpha", ".gitconfig")).isSymbolicLink());
    assert.equal(result.stderr.includes("ExperimentalWarning"), false);
    assert.equal(result.stderr.includes("supersecret"), true, "spawned agy must get raw proxy credentials from DB");
    const call = harness.fake
      .readCalls()
      .filter((entry) => entry.args[0] === "--no-server" && entry.args[1] === "acp")
      .at(-1);
    assert.equal(call?.proxy, `${rawProxy}/`);
  } finally {
    await harness.close();
  }
});
