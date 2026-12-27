import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { AgyRunner, startInteractiveNoBrowserLogin } from "../cli/agy-runner.js";
import { prepareIsolatedHome, removeIsolatedHome, validateIsolatedHomePath } from "../cli/isolated-home.js";
import { extractOAuthUrl, validateAuthorizationCode } from "../cli/login-flow.js";
import { GatewayStore } from "../store/db.js";
import { REAL_USAGE_PAYLOAD, installFakeAgy, successStreamEvents, type FakeAgyConfig } from "./fakes.js";
import { createTestHarness, seedAccount, type TestHarness } from "./server-harness.js";

const DIRECTORY_MODE_MASK = 0o777;

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

async function verifyRejectedLoginStarts(harness: TestHarness): Promise<void> {
  const duplicate = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "alpha" } });
  assert.equal(duplicate.status, 409);
  assert.equal((duplicate.body as { code: string }).code, "alias_taken");
  const badProxy = await harness.http("/api/accounts/login/start", {
    method: "POST",
    body: { alias: "new-one", proxyUrl: "ftp://example.com:21" },
  });
  assert.equal(badProxy.status, 400);
  assert.equal((badProxy.body as { code: string }).code, "invalid_proxy");
  const badAlias = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "   " } });
  assert.equal(badAlias.status, 400);
  assert.equal((badAlias.body as { code: string }).code, "invalid_alias");
}

async function startGammaLogin(harness: TestHarness, proxyUrl: string): Promise<{ sessionId: string; gammaHome: string }> {
  const hostGemini = join(harness.hostHome, ".gemini");
  writeFileSync(join(hostGemini, "settings.json"), '{"private":"host-only"}\n');
  mkdirSync(join(hostGemini, "conversations"), { recursive: true });
  writeFileSync(join(hostGemini, "conversations", "conv.json"), "{}\n");
  mkdirSync(join(hostGemini, "daemon"), { recursive: true });
  writeFileSync(join(hostGemini, "daemon", "daemon.json"), "{}\n");

  const started = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "gamma", proxyUrl } });
  assert.equal(started.status, 201);
  const startedBody = started.body as { ok: boolean; sessionId: string; alias: string; loginUrl: string; expiresAt: string };
  assert.equal(startedBody.ok, true);
  assert.equal(startedBody.alias, "gamma");
  assert.match(startedBody.loginUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
  assert.equal(Date.parse(startedBody.expiresAt) > Date.now(), true);

  const gammaHome = join(harness.accountsRoot, "gamma");
  assert.equal(existsSync(gammaHome), true);
  assert.equal(statSync(gammaHome).mode & DIRECTORY_MODE_MASK, 0o700);
  const gammaGemini = join(gammaHome, ".gemini");
  assert.deepEqual(readdirSync(gammaGemini).sort(), ["antigravity-cli", "config"]);
  assert.deepEqual(readdirSync(join(gammaGemini, "config")), ["rules"]);
  assert.deepEqual(readdirSync(join(gammaGemini, "antigravity-cli")), ["skills"]);
  assert.equal(readlinkSync(join(gammaGemini, "config", "rules")), resolve(hostGemini, "config", "rules"));
  assert.equal(readlinkSync(join(gammaGemini, "antigravity-cli", "skills")), resolve(hostGemini, "antigravity-cli", "skills"));
  for (const forbidden of ["installation_id", "settings.json", "conversations", "daemon"]) {
    assert.equal(existsSync(join(gammaGemini, forbidden)), false, `must not link or copy ${forbidden}`);
  }
  const loginCall = harness.fake.readCalls().find((call) => call.args[0] === "login" && call.args[1] === "--no-browser");
  assert.equal(loginCall?.home, "gamma");
  assert.equal(loginCall?.proxy, `${proxyUrl}/`);
  return { sessionId: startedBody.sessionId, gammaHome };
}

async function submitGammaCode(harness: TestHarness, sessionId: string, gammaHome: string, proxyUrl: string): Promise<void> {
  const invalid = await harness.http(`/api/accounts/login/${sessionId}/code`, {
    method: "POST",
    body: { code: "bad code with space" },
  });
  assert.equal(invalid.status, 400);
  assert.equal((invalid.body as { code: string }).code, "invalid_code");

  const submitted = await harness.http(`/api/accounts/login/${sessionId}/code`, {
    method: "POST",
    body: { code: "fake-auth-code-123" },
  });
  assert.equal(submitted.status, 200);
  const submittedBody = submitted.body as {
    ok: boolean;
    usageWarning: string | null;
    account: { id: string; alias: string; mode: string; homePath: string; proxyUrl: string; status: string; effectiveRemaining: { gemini: number | null } };
  };
  assert.equal(submittedBody.ok, true);
  assert.equal(submittedBody.usageWarning, null);
  assert.equal(submittedBody.account.alias, "gamma");
  assert.equal(submittedBody.account.mode, "isolated");
  assert.equal(submittedBody.account.homePath, realpathSync(gammaHome));
  assert.equal(submittedBody.account.proxyUrl, `${proxyUrl}/`);
  assert.equal(submittedBody.account.status, "ok");
  assert.equal(submittedBody.account.effectiveRemaining.gemini, 5.75);
  assert.equal(existsSync(join(gammaHome, ".fake-auth")), true);

  const logs = await harness.http("/api/logs");
  assert.equal((logs.body as { logs: unknown[] }).logs.length, 0, "login URLs and codes must not enter request logs");
  assert.equal(JSON.stringify(harness.fake.readCalls()).includes("fake-auth-code-123"), false);
  const replay = await harness.http(`/api/accounts/login/${sessionId}/code`, {
    method: "POST",
    body: { code: "fake-auth-code-123" },
  });
  assert.equal(replay.status, 410);
}

async function verifyWrongCodeCleanup(harness: TestHarness): Promise<void> {
  harness.configure({ badcode: { autoAuth: true, login: { expectedCode: "right-code" } } });
  const started = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "badcode" } });
  assert.equal(started.status, 201);
  const { sessionId } = started.body as { sessionId: string };
  const badHome = join(harness.accountsRoot, "badcode");
  assert.equal(existsSync(badHome), true);
  const failed = await harness.http(`/api/accounts/login/${sessionId}/code`, {
    method: "POST",
    body: { code: "wrong-code" },
  });
  assert.equal(failed.status, 400);
  const failedBody = failed.body as { ok: boolean; code: string; error: string };
  assert.equal(failedBody.ok, false);
  assert.equal(failedBody.code, "login_failed");
  assert.match(failedBody.error, /invalid authorization code/);
  assert.equal(existsSync(badHome), false);
  const accounts = await harness.http("/api/accounts");
  assert.equal(
    (accounts.body as { accounts: { alias: string }[] }).accounts.some((account) => account.alias === "badcode"),
    false,
  );
}

async function verifyCancelCleanup(harness: TestHarness): Promise<void> {
  harness.configure({});
  const started = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "cancelme" } });
  assert.equal(started.status, 201);
  const { sessionId } = started.body as { sessionId: string };
  const cancelHome = join(harness.accountsRoot, "cancelme");
  assert.equal(existsSync(cancelHome), true);
  const cancelled = await harness.http(`/api/accounts/login/${sessionId}/cancel`, { method: "POST" });
  assert.equal(cancelled.status, 200);
  assert.equal((cancelled.body as { cancelled: boolean }).cancelled, true);
  assert.equal(existsSync(cancelHome), false);
  const late = await harness.http(`/api/accounts/login/${sessionId}/code`, { method: "POST", body: { code: "late-code" } });
  assert.equal(late.status, 410);
  const again = await harness.http(`/api/accounts/login/${sessionId}/cancel`, { method: "POST" });
  assert.equal((again.body as { cancelled: boolean }).cancelled, false);
}

async function verifyNotSignedInCleanup(harness: TestHarness): Promise<void> {
  harness.configure({ locked: { autoAuth: true, loggedIn: false } });
  const started = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "locked" } });
  assert.equal(started.status, 201);
  const { sessionId } = started.body as { sessionId: string };
  const result = await harness.http(`/api/accounts/login/${sessionId}/code`, { method: "POST", body: { code: "some-code" } });
  assert.equal(result.status, 502);
  const body = result.body as { ok: boolean; code: string; error: string };
  assert.equal(body.ok, false);
  assert.equal(body.code, "not_signed_in");
  assert.match(body.error, /did not produce a signed-in session/);
  assert.equal(existsSync(join(harness.accountsRoot, "locked")), false);
}

test("isolated path guard and URL/code validators enforce security boundaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-path-test-"));
  try {
    const accountsRoot = join(root, "accounts");
    const hostHome = join(root, "host");
    mkdirSync(hostHome, { recursive: true });
    writeFileSync(join(hostHome, "host-file.txt"), "host");
    assert.equal(validateIsolatedHomePath(accountsRoot, accountsRoot).ok, false);
    assert.equal(validateIsolatedHomePath(accountsRoot, join(root, "accounts-evil", "x")).ok, false);
    assert.equal(validateIsolatedHomePath(accountsRoot, join(accountsRoot, "..", "escape")).ok, false);
    assert.equal(validateIsolatedHomePath(accountsRoot, join(accountsRoot, "ok-slug")).ok, true);
    const prepared = prepareIsolatedHome(join(accountsRoot, "ok-slug"), { accountsRoot, hostHome });
    assert.equal(prepared.ok, true);
    const nested = prepareIsolatedHome(join(accountsRoot, "nested", "deep"), { accountsRoot, hostHome });
    assert.equal(nested.ok, true);
    const nestedRemoval = await removeIsolatedHome(join(accountsRoot, "nested", "deep"), { accountsRoot, hostHome });
    assert.equal(nestedRemoval.ok, false);
    assert.equal(nested.ok && existsSync(nested.homePath), true);
    const outside = join(root, "outside-dir");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.txt"), "keep");
    assert.equal((await removeIsolatedHome(outside, { accountsRoot, hostHome })).ok, false);
    assert.equal(existsSync(join(outside, "keep.txt")), true);
    assert.equal((await removeIsolatedHome(hostHome, { accountsRoot, hostHome })).ok, false);
    assert.equal(existsSync(hostHome), true);
    assert.equal(existsSync(join(hostHome, "host-file.txt")), true);

    const url = extractOAuthUrl("\u001b[32mVisit https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz now\u001b[0m");
    assert.equal(url, "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz");
    assert.equal(extractOAuthUrl("no link here"), null);
    assert.equal(validateAuthorizationCode("  fake-code_123  ").ok, true);
    assert.equal(validateAuthorizationCode("").ok, false);
    assert.equal(validateAuthorizationCode("bad code").ok, false);
    assert.equal(validateAuthorizationCode("line\nbreak").ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("interactive login flow: isolated HOME symlinks, proxy env, code exchange, cancel, and failures", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    seedAccount(harness, "alpha");
    harness.configure({});
    await verifyRejectedLoginStarts(harness);
    const proxyUrl = "http://127.0.0.1:8888";
    const { sessionId, gammaHome } = await startGammaLogin(harness, proxyUrl);
    await submitGammaCode(harness, sessionId, gammaHome, proxyUrl);
    await verifyWrongCodeCleanup(harness);
    await verifyCancelCleanup(harness);
    await verifyNotSignedInCleanup(harness);
  } finally {
    await harness.close();
  }
});

test("pending interactive login auto-expires and removes its incomplete directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-expiry-test-"));
  const hostHome = join(root, "host-home");
  const accountsRoot = join(root, "accounts");
  mkdirSync(hostHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(hostHome, "host-marker.txt"), "keep");
  const fake = installFakeAgy(root);
  const config: FakeAgyConfig = {
    logFile: fake.logPath,
    usagePayload: REAL_USAGE_PAYLOAD,
    default: { autoAuth: true, print: { events: successStreamEvents(["unused"]) } },
  };
  fake.writeConfig(config);
  const store = new GatewayStore({ dbPath: join(root, "state.db") });
  try {
    const runner = new AgyRunner({ binary: fake.scriptPath, hostHome, accountsRoot, baseEnv: fake.env });
    let closedSessionId: string | null = null;
    const started = await startInteractiveNoBrowserLogin("ephemeral", null, {
      store,
      runner,
      hostHome,
      accountsRoot,
      baseEnv: fake.env,
      urlWaitMs: 2000,
      totalTimeoutMs: 250,
      onClose: (sessionId: string) => {
        closedSessionId = sessionId;
      },
    });
    assert.equal(started.ok, true);
    if (!started.ok) {
      return;
    }
    const homePath = started.handle.homePath;
    assert.equal(existsSync(homePath), true);
    await delay(650);
    assert.equal(existsSync(homePath), false);
    assert.equal(closedSessionId, started.handle.sessionId);
    const late = await started.handle.submitCode("late-code");
    assert.equal(late.ok, false);
    if (!late.ok) {
      assert.equal(late.code, "expired");
    }
    assert.equal(store.listAccounts().length, 0);
    assert.equal(existsSync(hostHome), true);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
