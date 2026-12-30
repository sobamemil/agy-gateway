import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAcpOptionArguments, resolveDbPath } from "../acp/cli.js";
import { createTestHarness, type TestHarness } from "./server-harness.js";

const ACP_CLI_PATH = fileURLToPath(new URL("../acp/cli.js", import.meta.url));

interface CliRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface AcpLogEntry {
  readonly status: string;
  readonly interface: string;
  readonly accountId: string | null;
  readonly accountAlias: string | null;
  readonly bucket: string | null;
  readonly latencyMs: number | null;
  readonly error: string | null;
}

const harnessPromise = createTestHarness();

after(async () => {
  await (await harnessPromise).close();
});

function runAcpCli(args: readonly string[], env: NodeJS.ProcessEnv, stdinText: string): Promise<CliRunResult> {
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

function cliEnvironment(harness: TestHarness, gatewayUrl: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...harness.fake.env,
    AGY_BIN: harness.fake.scriptPath,
    HOME: harness.hostHome,
    AGY_GATEWAY_HOME: harness.gatewayHome,
    AGY_GATEWAY_URL: gatewayUrl,
    AGY_GATEWAY_DB_PATH: join(harness.gatewayHome, "state.db"),
  };
}

async function acpLogs(harness: TestHarness): Promise<AcpLogEntry[]> {
  const response = await harness.http("/api/logs?interface=acp&limit=50");
  assert.equal(response.status, 200);
  return (response.body as { logs: AcpLogEntry[] }).logs;
}

test("ACP CLI: module import guard, --version, --help, and invalid --bucket exit cleanly", async () => {
  const harness = await harnessPromise;
  const baseEnv = cliEnvironment(harness, harness.baseUrl);
  const parsed = parseAcpOptionArguments(["--version", "--bucket", "3p"]);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.version, true);
    assert.equal(parsed.value.failover, true);
    assert.equal(parsed.value.bucket, "3p");
    assert.equal(parsed.value.legacyModels, false);
  }
  const legacyParsed = parseAcpOptionArguments(["--legacy-models", "--bucket=gemini", "--sandbox"]);
  assert.equal(legacyParsed.ok, true);
  if (legacyParsed.ok) {
    assert.equal(legacyParsed.value.legacyModels, true);
    assert.equal(legacyParsed.value.failover, false);
    assert.equal(legacyParsed.value.bucket, "gemini");
    assert.deepEqual(legacyParsed.value.extraArgs, ["--sandbox"]);
  }
  assert.match(resolveDbPath({ AGY_GATEWAY_DB_PATH: "/tmp/custom.db" }), /custom\.db$/);
  const version = await runAcpCli(["--version"], baseEnv, "");
  assert.equal(version.code, 0);
  assert.equal(version.stdout, "agy-gateway-acp 0.7.1\n");
  assert.equal(version.stderr, "");
  const shortVersion = await runAcpCli(["-v"], baseEnv, "");
  assert.equal(shortVersion.code, 0);
  assert.equal(shortVersion.stdout, "agy-gateway-acp 0.7.1\n");
  const help = await runAcpCli(["--help"], baseEnv, "");
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: agy-gateway-acp/);
  assert.match(help.stdout, /--legacy-models/);
  assert.match(help.stdout, /--no-failover/);
  assert.equal(help.stderr, "");
  const invalid = await runAcpCli(["--bucket", "nope"], baseEnv, "");
  assert.equal(invalid.code, 2);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /Invalid bucket/);
  const missing = await runAcpCli(["--bucket"], baseEnv, "");
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /requires a value/);
  assert.equal(harness.fake.readCalls().length, 0);
});

test("ACP CLI: daemon selection failure exits 1 without spawning agy or bypassing to SQLite", async () => {
  const harness = await harnessPromise;
  const baseEnv = cliEnvironment(harness, harness.baseUrl);
  const result = await runAcpCli(["--bucket", "3p"], baseEnv, "");
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /exhausted|quota/i);
  assert.equal(result.stderr.includes("ExperimentalWarning"), false);
  assert.equal(harness.fake.readCalls().length, 0);
  assert.equal((await acpLogs(harness)).length, 0);
});

test("ACP CLI: spawns agy --no-server acp in selected HOME and pipes JSON-RPC bytes unchanged", async () => {
  const harness = await harnessPromise;
  const baseEnv = cliEnvironment(harness, harness.baseUrl);
  const payload =
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"test","version":"1.0"}}}\n' +
    '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}\n';
  const result = await runAcpCli(["--bucket", "gemini"], baseEnv, payload);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, payload);
  assert.equal(result.stderr, "ACP_HOME=alpha PROXY= ARGS=\n");
  const call = harness.fake.readCalls().filter((entry) => entry.args[0] === "--no-server" && entry.args[1] === "acp").at(-1);
  assert.deepEqual(call?.args, ["--no-server", "acp"]);
  assert.equal(call?.home, "alpha");
  assert.equal(call?.proxy, null);

  const logs = await acpLogs(harness);
  assert.equal(logs.length, 1, "ACP must record exactly one completion row");
  assert.equal(logs[0].status, "success");
  assert.equal(logs[0].interface, "acp");
  assert.equal(logs[0].accountId, "acc-alpha");
  assert.equal(logs[0].bucket, "gemini");
  assert.equal(logs[0].error, null);
  assert.equal(typeof logs[0].latencyMs === "number" && logs[0].latencyMs >= 0, true);
});

test("ACP CLI: spawn failure (ENOENT) exits 1 and never posts terminal completion", async () => {
  const harness = await harnessPromise;
  const baseEnv = { ...cliEnvironment(harness, harness.baseUrl), AGY_BIN: join(harness.root, "missing-agy") };
  const logsBefore = (await acpLogs(harness)).length;
  const result = await runAcpCli(["--bucket", "gemini"], baseEnv, '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /failed to start agy/i);
  assert.equal((await acpLogs(harness)).length, logsBefore);
});

test("ACP CLI: forwards extra agy acp args and the selected account HTTPS_PROXY", async () => {
  const harness = await harnessPromise;
  const baseEnv = cliEnvironment(harness, harness.baseUrl);
  const proxyUrl = "http://127.0.0.1:9999";
  const patched = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { proxyUrl } });
  assert.equal(patched.status, 200);
  const payload = '{"jsonrpc":"2.0","id":7,"method":"session/prompt","params":{"sessionId":"s","prompt":[{"type":"text","text":"hi"}]}}\n';
  const result = await runAcpCli(["--bucket=gemini", "--sandbox", "--disable-telemetry"], baseEnv, payload);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, payload);
  assert.equal(result.stderr, "ACP_HOME=alpha PROXY=http://127.0.0.1:9999/ ARGS=--sandbox,--disable-telemetry\n");
  const call = harness.fake.readCalls().filter((entry) => entry.args[0] === "--no-server" && entry.args[1] === "acp").at(-1);
  assert.deepEqual(call?.args, ["--no-server", "acp", "--sandbox", "--disable-telemetry"]);
  assert.equal(call?.proxy, "http://127.0.0.1:9999/");
});

async function unusedLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = address !== null && typeof address === "object" ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("ACP CLI: fails closed without spawning agy when the daemon is unreachable even with a populated DB", async () => {
  const harness = await harnessPromise;
  const closedPort = await unusedLoopbackPort();
  const unreachableEnv = cliEnvironment(harness, `http://127.0.0.1:${closedPort}`);
  const payload = '{"jsonrpc":"2.0","id":99,"method":"initialize","params":{}}\n';
  const callsBefore = harness.fake.readCalls().length;
  const logsBefore = (await acpLogs(harness)).length;
  const result = await runAcpCli(["--bucket", "gemini"], unreachableEnv, payload);
  assert.equal(result.code, 1, "unreachable daemon must fail closed instead of bypassing to SQLite");
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /selection failed|unreachable|fetch failed/i);
  assert.equal(result.stderr.includes("ExperimentalWarning"), false);
  assert.equal(harness.fake.readCalls().length, callsBefore, "must never spawn agy when daemon is unreachable");
  assert.equal((await acpLogs(harness)).length, logsBefore, "unreachable daemon receives no lifecycle events");
});

function writeFakeAgyScript(root: string, name: string, source: string): string {
  const scriptPath = join(root, name);
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const FAKE_ACP_SESSION_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const result = {
  sessionId: "sess-cli-test",
  models: {
    currentModelId: "gemini-4-neon-high",
    availableModels: [
      { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
      { modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" }
    ]
  },
  modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini Neon" },
        { value: "gemini-4-carbon", name: "Gemini Carbon" }
      ]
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
        { value: "high", name: "High" }
      ]
    }
  ]
};
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  }
});
`;

async function activeRequestCount(harness: TestHarness): Promise<number> {
  const response = await harness.http("/api/overview");
  assert.equal(response.status, 200);
  return (response.body as { activeRequests: number }).activeRequests;
}

test("ACP CLI: default mode strips result.models and --legacy-models preserves it via dist/acp/cli.js", async () => {
  const harness = await harnessPromise;
  const fakeBinary = writeFakeAgyScript(harness.root, "fake-agy-acp-models", FAKE_ACP_SESSION_SCRIPT);
  const env = { ...cliEnvironment(harness, harness.baseUrl), AGY_BIN: fakeBinary };
  const request = '{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/tmp","mcpServers":[]}}\n';
  const logsBefore = (await acpLogs(harness)).length;

  const normalized = await runAcpCli(["--bucket", "gemini"], env, request);
  assert.equal(normalized.code, 0, normalized.stderr);
  const normalizedMsg = JSON.parse(normalized.stdout.trim()) as { id: number; result: Record<string, unknown> };
  assert.equal(normalizedMsg.id, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(normalizedMsg.result, "models"), false);
  assert.equal(Array.isArray(normalizedMsg.result.configOptions), true);
  assert.equal((normalizedMsg.result.configOptions as unknown[]).length, 2);

  const noFailover = await runAcpCli(["--no-failover"], env, request);
  assert.equal(noFailover.code, 0);
  assert.equal(noFailover.stdout, normalized.stdout);

  const legacy = await runAcpCli(["--bucket", "gemini", "--legacy-models"], env, request);
  assert.equal(legacy.code, 0, legacy.stderr);
  const legacyMsg = JSON.parse(legacy.stdout.trim()) as {
    id: number;
    result: { models?: { availableModels?: unknown[] } };
  };
  assert.equal(legacyMsg.id, 1);
  assert.equal(Array.isArray(legacyMsg.result.models?.availableModels), true);
  assert.equal(legacyMsg.result.models?.availableModels?.length, 2);

  assert.equal((await acpLogs(harness)).length, logsBefore + 3);
  assert.equal(await activeRequestCount(harness), 0);
});

test("ACP CLI: exits promptly on early child exit with open stdin and delivers session_end", async () => {
  const harness = await harnessPromise;
  const fakeBinary = writeFakeAgyScript(harness.root, "fake-agy-early-exit", "process.exit(7);");
  const env = { ...cliEnvironment(harness, harness.baseUrl), AGY_BIN: fakeBinary };
  const logsBefore = (await acpLogs(harness)).length;

  const child = spawn(process.execPath, [ACP_CLI_PATH, "--bucket", "gemini"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`agy-gateway-acp hung with open stdin, stderr=${stderr}`));
      }, 5000);
      child.once("close", (code: number | null) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exitCode, 7, stderr);
  } finally {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }
  }

  const logsAfter = await acpLogs(harness);
  assert.equal(logsAfter.length, logsBefore + 1);
  assert.equal(logsAfter[0].status, "error");
  assert.equal(await activeRequestCount(harness), 0);
});

test("ACP CLI: handles early parent stdout close (EPIPE) without crashing and delivers session_end", async () => {
  const harness = await harnessPromise;
  const burstScript = [
    'process.stdout.on("error", () => process.exit(0));',
    'const chunk = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { pad: "x".repeat(65536) } }) + "\\n";',
    'for (let index = 0; index < 16; index += 1) { process.stdout.write(chunk); }',
    'setTimeout(() => process.exit(0), 50);',
  ].join("\n");
  const fakeBinary = writeFakeAgyScript(harness.root, "fake-agy-stdout-burst", burstScript);
  const env = { ...cliEnvironment(harness, harness.baseUrl), AGY_BIN: fakeBinary };
  const logsBefore = (await acpLogs(harness)).length;

  const child = spawn(process.execPath, [ACP_CLI_PATH, "--bucket", "gemini"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let stdoutDestroyed = false;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.on("data", () => {
    if (!stdoutDestroyed) {
      stdoutDestroyed = true;
      child.stdout.destroy();
    }
  });

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`agy-gateway-acp hung after stdout destroy, stderr=${stderr}`));
      }, 5000);
      child.once("close", (code: number | null) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(stdoutDestroyed, true, "expected parent to destroy stdout on first chunk");
    assert.equal(exitCode, 0, stderr);
    assert.equal(/uncaughtException|ERR_UNHANDLED_ERROR|Unhandled 'error'/iu.test(stderr), false, stderr);
  } finally {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }
  }

  const logsAfter = await acpLogs(harness);
  assert.equal(logsAfter.length, logsBefore + 1);
  assert.equal(logsAfter[0].status, "success");
  assert.equal(await activeRequestCount(harness), 0);
});
