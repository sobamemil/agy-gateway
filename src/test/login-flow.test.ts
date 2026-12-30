import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { AgyRunner, parseLoginStatusIdentity, startInteractiveNoBrowserLogin } from "../cli/agy-runner.js";
import { prepareIsolatedHome, removeIsolatedHome, validateIsolatedHomePath } from "../cli/isolated-home.js";
import {
  extractOAuthUrl,
  extractPlanSelectionPrompt,
  validateAuthorizationCode,
  validatePlanSelection,
} from "../cli/login-flow.js";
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

test("extractPlanSelectionPrompt and validatePlanSelection parse multi-plan CLI prompts cleanly", () => {
  const raw = [
    "\u001b[1mSelect a plan for person@example.com:\u001b[0m",
    "  1. Google AI Pro",
    "  2. Gemini Team Standard (Business)",
    "Enter plan number (1-2, or q to cancel): ",
  ].join("\n");
  const parsed = extractPlanSelectionPrompt(raw);
  assert.deepEqual(parsed, {
    header: "Select a plan for person@example.com:",
    options: [
      { index: 1, label: "Google AI Pro" },
      { index: 2, label: "Gemini Team Standard (Business)" },
    ],
  });
  assert.equal(extractPlanSelectionPrompt("Paste the authorization code and press Enter:"), null);
  assert.deepEqual(validatePlanSelection(2, 2), { ok: true, value: 2 });
  assert.deepEqual(validatePlanSelection(" 1 ", 2), { ok: true, value: 1 });
  assert.equal(validatePlanSelection(0, 2).ok, false);
  assert.equal(validatePlanSelection(3, 2).ok, false);
  assert.equal(validatePlanSelection(1.5, 2).ok, false);
  assert.equal(validatePlanSelection("q", 2).ok, false);
});

test("HTTP login flow supports multi-plan selection (Personal + Business) and cancel during plan selection", async () => {
  const harness = await createTestHarness();
  try {
    harness.configure({
      "biz-account": {
        login: {
          expectedCode: "multi-plan-code",
          planHeader: "Select a plan for same-id@example.com:",
          plans: ["Google AI Pro", "Gemini Team Standard (Business)"],
          expectedPlanIndex: 2,
        },
      },
      "cancel-plan": {
        login: {
          expectedCode: "cancel-plan-code",
          plans: ["Google AI Pro", "Gemini Team Standard (Business)"],
        },
      },
    });

    const started = await harness.http("/api/accounts/login/start", {
      method: "POST",
      body: { alias: "biz-account" },
    });
    assert.equal(started.status, 201);
    const sessionId = (started.body as { sessionId: string }).sessionId;

    const codeResp = await harness.http(`/api/accounts/login/${sessionId}/code`, {
      method: "POST",
      body: { code: "multi-plan-code" },
    });
    assert.equal(codeResp.status, 200);
    const codeBody = codeResp.body as {
      ok: boolean;
      status: string;
      sessionId: string;
      alias: string;
      planPrompt: { header: string; options: Array<{ index: number; label: string }> };
    };
    assert.equal(codeBody.ok, true);
    assert.equal(codeBody.status, "plan_selection_required");
    assert.equal(codeBody.sessionId, sessionId);
    assert.deepEqual(codeBody.planPrompt.options, [
      { index: 1, label: "Google AI Pro" },
      { index: 2, label: "Gemini Team Standard (Business)" },
    ]);

    // Invalid plan selection keeps the session alive for retry.
    const invalidPlan = await harness.http(`/api/accounts/login/${sessionId}/plan`, {
      method: "POST",
      body: { planIndex: 99 },
    });
    assert.equal(invalidPlan.status, 400);
    assert.equal((invalidPlan.body as { code: string }).code, "invalid_plan");

    // Valid plan selection completes sign-in and persists the account.
    const planResp = await harness.http(`/api/accounts/login/${sessionId}/plan`, {
      method: "POST",
      body: { planIndex: 2 },
    });
    assert.equal(planResp.status, 200);
    const planBody = planResp.body as { ok: boolean; account: { alias: string; status: string } };
    assert.equal(planBody.ok, true);
    assert.equal(planBody.account.alias, "biz-account");
    assert.equal(planBody.account.status, "ok");

    // Cancelling during plan selection cleans up the child process and isolated home.
    const startedCancel = await harness.http("/api/accounts/login/start", {
      method: "POST",
      body: { alias: "cancel-plan" },
    });
    assert.equal(startedCancel.status, 201);
    const cancelSessionId = (startedCancel.body as { sessionId: string }).sessionId;
    const cancelCode = await harness.http(`/api/accounts/login/${cancelSessionId}/code`, {
      method: "POST",
      body: { code: "cancel-plan-code" },
    });
    assert.equal(cancelCode.status, 200);
    assert.equal((cancelCode.body as { status: string }).status, "plan_selection_required");
    const cancelled = await harness.http(`/api/accounts/login/${cancelSessionId}/cancel`, {
      method: "POST",
      body: {},
    });
    assert.equal(cancelled.status, 200);
    assert.equal((cancelled.body as { cancelled: boolean }).cancelled, true);
    assert.equal(existsSync(join(harness.accountsRoot, "cancel-plan")), false);
  } finally {
    await harness.close();
  }
});

test("parseLoginStatusIdentity parses email and auth label cleanly", () => {
  assert.deepEqual(parseLoginStatusIdentity("Signed in as Person@Example.COM (Google OAuth).\n"), {
    email: "person@example.com",
    authLabel: "Google OAuth",
  });
  assert.deepEqual(parseLoginStatusIdentity("\u001b[32mSigned in as work@company.com (Business).\u001b[0m"), {
    email: "work@company.com",
    authLabel: "Business",
  });
  assert.deepEqual(parseLoginStatusIdentity("Signed in as solo@example.com."), {
    email: "solo@example.com",
    authLabel: null,
  });
  assert.deepEqual(parseLoginStatusIdentity("Signed in as fake"), {
    email: null,
    authLabel: null,
  });
});

test("HTTP login flow blocks duplicate (email, plan) accounts while allowing distinct plans on the same email", async () => {
  const harness = await createTestHarness();
  try {
    seedAccount(harness, "existing-one");
    harness.configure({
      "existing-one": { autoAuth: true, email: "same@example.com" },
      "dup-single": { email: "same@example.com", login: { expectedCode: "dup-code" } },
      "multi-personal": {
        email: "multi@example.com",
        login: {
          expectedCode: "mp-1",
          plans: ["Google AI Pro", "Gemini Team Standard (Business)"],
          expectedPlanIndex: 1,
        },
      },
      "multi-business": {
        email: "multi@example.com",
        login: {
          expectedCode: "mp-2",
          plans: ["Google AI Pro", "Gemini Team Standard (Business)"],
          expectedPlanIndex: 2,
        },
      },
      "multi-business-dup": {
        email: "multi@example.com",
        login: {
          expectedCode: "mp-3",
          plans: ["Google AI Pro", "Gemini Team Standard (Business)"],
          expectedPlanIndex: 2,
        },
      },
    });

    // Even before alpha has been refreshed (email is still NULL in DB), duplicate login backfills and blocks.
    const dupStart = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "dup-single" } });
    assert.equal(dupStart.status, 201);
    const dupResp = await harness.http(`/api/accounts/login/${(dupStart.body as { sessionId: string }).sessionId}/code`, {
      method: "POST",
      body: { code: "dup-code" },
    });
    assert.equal(dupResp.status, 409);
    assert.equal((dupResp.body as { code: string }).code, "duplicate_account");
    assert.equal(existsSync(join(harness.accountsRoot, "dup-single")), false);

    // Same email with plan 1 and plan 2 are both allowed.
    const p1Start = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "multi-personal" } });
    const p1Sid = (p1Start.body as { sessionId: string }).sessionId;
    assert.equal((await harness.http(`/api/accounts/login/${p1Sid}/code`, { method: "POST", body: { code: "mp-1" } })).status, 200);
    const p1Done = await harness.http(`/api/accounts/login/${p1Sid}/plan`, { method: "POST", body: { planIndex: 1 } });
    assert.equal(p1Done.status, 200);
    assert.equal((p1Done.body as { account: { email: string; planLabel: string } }).account.email, "multi@example.com");
    assert.equal((p1Done.body as { account: { planLabel: string } }).account.planLabel, "Google AI Pro");

    const p2Start = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "multi-business" } });
    const p2Sid = (p2Start.body as { sessionId: string }).sessionId;
    assert.equal((await harness.http(`/api/accounts/login/${p2Sid}/code`, { method: "POST", body: { code: "mp-2" } })).status, 200);
    const p2Done = await harness.http(`/api/accounts/login/${p2Sid}/plan`, { method: "POST", body: { planIndex: 2 } });
    assert.equal(p2Done.status, 200);
    assert.equal((p2Done.body as { account: { planLabel: string } }).account.planLabel, "Gemini Team Standard (Business)");

    // Adding plan 2 a second time for the same email is rejected as duplicate_account and cleaned up.
    const p3Start = await harness.http("/api/accounts/login/start", { method: "POST", body: { alias: "multi-business-dup" } });
    const p3Sid = (p3Start.body as { sessionId: string }).sessionId;
    assert.equal((await harness.http(`/api/accounts/login/${p3Sid}/code`, { method: "POST", body: { code: "mp-3" } })).status, 200);
    const p3Dup = await harness.http(`/api/accounts/login/${p3Sid}/plan`, { method: "POST", body: { planIndex: 2 } });
    assert.equal(p3Dup.status, 409);
    assert.equal((p3Dup.body as { code: string }).code, "duplicate_account");
    assert.equal(existsSync(join(harness.accountsRoot, "multi-business-dup")), false);
  } finally {
    await harness.close();
  }
});
