import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness, makeCreateAccountInput, seedAccount } from "./server-harness.js";

const main = fileURLToPath(new URL("../server/main.js", import.meta.url));

async function setup(t: TestContext) {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  t.after(() => harness.close());
  const binary = join(harness.root, "interactive.cjs");
  writeFileSync(binary, `#!/usr/bin/env node
const {HOME, AGY_GATEWAY_AUTH_TOKEN, HTTPS_PROXY} = process.env;
console.log(JSON.stringify({HOME, AGY_GATEWAY_AUTH_TOKEN, HTTPS_PROXY, args:process.argv.slice(2)}));
if (process.argv.includes("wait")) {
  setInterval(() => {}, 1000);
} else {
  process.exitCode = Number(process.env.CHILD_EXIT ?? 0);
}
`, { mode: 0o755 });
  const env = {
    PATH: process.env.PATH, HOME: harness.hostHome, AGY_BIN: binary, AGY_GATEWAY_URL: harness.baseUrl,
    AGY_GATEWAY_HOME: harness.gatewayHome, AGY_GATEWAY_PORT: "invalid",
  };
  function launch(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    return spawn(process.execPath, [main, ...args], { env: { ...env, ...overrides }, timeout: 10_000 });
  }
  async function cli(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const child = launch(args, overrides);
    child.stdin.end();
    const [[code], stdout, stderr] = await Promise.all([once(child, "close"), text(child.stdout), text(child.stderr)]);
    return { code, stdout, stderr };
  }
  return { harness, cli, launch };
}

test("built entrypoint serves on bare, serve and start", async t => {
  const { launch, harness } = await setup(t);
  for (const args of [[], ["serve"], ["start"]]) {
    const child = launch(args, { AGY_GATEWAY_PORT: "0", AGY_GATEWAY_HOME: join(harness.root, "scratch") });
    const closed = once(child, "close");
    try {
      const lines = createInterface({ input: child.stdout });
      const [line] = await once(lines, "line");
      const url = String(line).match(/http:\/\/127\.0\.0\.1:[0-9]+/u)?.[0];
      assert.ok(url);
      assert.equal((await fetch(url + "/health")).status, 200);
    } finally {
      child.kill("SIGTERM");
      assert.equal((await closed)[0], 0);
    }
  }
});

test("built help, version, accounts, authentication guard and connection errors", async t => {
  const { cli, harness } = await setup(t);
  seedAccount(harness, "alpha");
  for (const args of [["--help"], ["run", "-h"], ["doctor", "--help"], ["serve", "-h"]]) {
    const result = await cli(args);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Usage: agy-gateway/);
  }
  for (const args of [["--version"], ["list", "-v"]]) {
    assert.equal((await cli(args)).stdout.trim(), "agy-gateway 0.7.2");
  }
  const list = await cli(["list", "--gateway-url", harness.baseUrl]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /ALIAS +MODE +STATUS +GEMINI 5H\/W +3P 5H\/W\nalpha +isolated +ok +41\.15%\/5\.75% +off\/0%/);
  const failure = await cli(["ls", "--gateway-url", "http://127.0.0.1:1"]);
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /daemon/i);
  const blocked = await cli(["run", "--gateway-url", "http://remote.invalid", "--auth-token", "fixture"]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /plaintext/);
  assert.doesNotMatch(blocked.stderr, /fixture/);
});

test("doctor inspects without writes, fixes safe issues and preserves a real Library", async t => {
  const { cli, harness } = await setup(t);
  const { homePath } = seedAccount(harness, "alpha");
  const git = join(harness.hostHome, ".gitconfig");
  writeFileSync(git, "fixture");
  const library = join(homePath, "Library");
  symlinkSync(harness.hostHome, library);
  chmodSync(homePath, 0o755);
  const report = await cli(["doctor"]);
  assert.equal(report.code, 1);
  assert.match(report.stdout, /ISSUE.*Library/);
  assert.match(report.stdout, /0700/);
  assert.match(report.stdout, /\.gitconfig/);
  assert.ok(existsSync(library));
  assert.equal((await cli(["doctor", "--fix"])).code, 0);
  assert.ok(!lstatSync(library, { throwIfNoEntry: false }));
  assert.equal(realpathSync(join(homePath, ".gitconfig")), realpathSync(git));
  assert.match((await cli(["doctor"])).stdout, /OK.*alpha/);
  mkdirSync(join(library, "Caches", "Homebrew"), { recursive: true });
  assert.equal((await cli(["doctor"])).code, 0);
  assert.equal((await cli(["doctor", "--fix"])).code, 0);
  const keychains = join(library, "Keychains");
  mkdirSync(keychains);
  const blocked = await cli(["doctor", "--fix"]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /Library\/Keychains/);
  assert.ok(lstatSync(keychains).isDirectory());
});

test("auto routing repairs before launch, forwards arguments, loads proxy and releases on failure", async t => {
  const { cli, harness } = await setup(t);
  const { account, homePath } = seedAccount(harness, "alpha");
  const { store, tracker } = harness.gateway.context;
  const requests: string[] = [];
  const releases: string[] = [];
  harness.gateway.server.on("request", request => {
    if (request.url === "/api/router/select" || request.url === "/api/events/acp") {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        if (request.url === "/api/router/select") {
          requests.push(raw);
        } else if (JSON.parse(raw).event === "session_release") {
          releases.push(JSON.parse(raw).sessionId);
        }
      });
    }
  });
  const proxyUrl = "http://demo:fixture@localhost:8888";
  store.updateAccount(account.id, { proxyUrl });
  symlinkSync(harness.hostHome, join(homePath, "Library"));
  const result = await cli(["run", "--bucket", "gemini", "--model", "gemini-4-neon", "--", "--version", "a b"],
    { CHILD_EXIT: "7", AGY_GATEWAY_AUTH_TOKEN: "fixture" });
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stderr, /Account: alpha .*mode=isolated/);
  assert.deepEqual(JSON.parse(result.stdout), { HOME: homePath, HTTPS_PROXY: proxyUrl, args: ["--version", "a b"] });
  assert.ok(!existsSync(join(homePath, "Library")));
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0]);
  assert.equal(body.model, "gemini-4-neon");
  assert.equal(body.bucket, "gemini");
  assert.equal(body.reserve, true);
  assert.equal(body.softConcurrency, true);
  assert.equal(tracker.sessionSnapshot().size, 0);
  for (const overrides of [{ AGY_BIN: join(harness.root, "absent") }, { AGY_GATEWAY_DB_PATH: join(harness.root, "missing") }]) {
    assert.equal((await cli(["run"], overrides)).code, 1);
    assert.equal(tracker.sessionSnapshot().size, 0);
  }
  mkdirSync(join(homePath, "Library", "Keychains"), { recursive: true });
  const blocked = await cli(["run"]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /Library\/Keychains/);
  assert.equal(blocked.stdout, "");
  assert.equal(requests.length, 4);
  assert.deepEqual(releases, requests.map(raw => JSON.parse(raw).sessionId));
  const overview = (await harness.http("/api/overview")).body as { activeRequests: number };
  assert.equal(overview.activeRequests, 0);
});

test("exec pins aliases and IDs, rejects paused accounts and never repairs host", async t => {
  const { cli, harness } = await setup(t);
  const { store, tracker } = harness.gateway.context;
  const { account, homePath } = seedAccount(harness, "alpha");
  const rules = join(homePath, ".gemini/config/rules");
  unlinkSync(rules);
  assert.equal((await cli(["exec", "--account", "ALPHA"])).code, 0);
  assert.ok(lstatSync(rules).isSymbolicLink());
  store.updateAccount(account.id, { status: "paused" });
  assert.match((await cli(["run", "--account", account.id])).stderr, /paused/);
  assert.match((await cli(["run", "--account", "missing"])).stderr, /not found/i);
  const library = join(harness.hostHome, "Library");
  symlinkSync(harness.root, library);
  store.addAccount(makeCreateAccountInput({ alias: "Local", id: "h", mode: "host", homePath: harness.hostHome }));
  const result = await cli(["run", "--account", "h"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).HOME, harness.hostHome);
  assert.ok(lstatSync(library).isSymbolicLink());
  assert.equal(tracker.sessionSnapshot().size, 0);
});

test("interactive sessions forward signals and release the reservation", async t => {
  const { harness, launch } = await setup(t);
  seedAccount(harness, "alpha");
  const { tracker } = harness.gateway.context;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const child = launch(["run", "--", "wait"]);
    const closed = once(child, "close");
    const ready = await Promise.race([once(child.stdout, "data"), closed]);
    assert.ok(Buffer.isBuffer(ready[0]));
    assert.equal(tracker.sessionSnapshot().size, 1);
    child.kill(signal);
    assert.equal((await closed)[0], signal === "SIGTERM" ? 143 : 130);
    assert.equal(tracker.sessionSnapshot().size, 0);
    assert.equal(tracker.total(), 0);
  }
});

test("concurrent repairs converge and symlinked account roots never change host content", async t => {
  const { harness, cli } = await setup(t);
  const home = join(harness.accountsRoot, "scratch");
  mkdirSync(home);
  writeFileSync(join(harness.hostHome, ".gitconfig"), "fixture");
  symlinkSync(harness.hostHome, join(home, "Library"));
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => cli(["doctor", "--fix"])));
  for (const result of concurrent) {
    assert.equal(result.code, 0, result.stdout + result.stderr);
  }
  assert.ok(lstatSync(join(home, ".gitconfig")).isSymbolicLink());
  const alternate = join(harness.root, "other");
  mkdirSync(alternate);
  symlinkSync(harness.hostHome, join(alternate, "accounts"));
  const result = await cli(["doctor", "--fix"], { AGY_GATEWAY_HOME: alternate });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /ISSUE/);
  assert.ok(!existsSync(join(harness.hostHome, ".gemini/.gemini")));
});
