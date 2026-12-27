import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createTestHarness, type TestHarness } from "./server-harness.js";

interface SelectionOk {
  readonly ok: true;
  readonly account: { readonly id: string; readonly alias: string; readonly homePath: string; readonly activeConcurrency: number };
  readonly reason: string;
  readonly bucket: string;
  readonly interface: string;
  readonly policy: string;
  readonly effectiveRemainingPct: number | null;
}

interface SelectionFailure {
  readonly ok: false;
  readonly reason: string;
  readonly retryAfterMs: number | null;
  readonly detail: string;
}

interface AcpLogEntry {
  readonly status: string;
  readonly interface: string;
  readonly accountId: string | null;
  readonly accountAlias: string | null;
  readonly error: string | null;
}

const harnessPromise = createTestHarness();

after(async () => {
  await (await harnessPromise).close();
});

async function select(harness: TestHarness, query: string): Promise<{ status: number; body: unknown }> {
  const response = await harness.http(`/api/router/select?${query}`);
  return { status: response.status, body: response.body };
}

async function postAcpEvent(harness: TestHarness, body: Record<string, unknown>): Promise<number> {
  const response = await harness.http("/api/events/acp", { method: "POST", body });
  return response.status;
}

async function alphaConcurrency(harness: TestHarness): Promise<number> {
  const response = await harness.http("/api/accounts/acc-alpha");
  const body = response.body as { account: { activeConcurrency: number } };
  return body.account.activeConcurrency;
}

test("ACP routing: select endpoint respects buckets, policy, concurrency events, and lifecycle logs", async () => {
  const harness = await harnessPromise;
  const gemini = await select(harness, "interface=acp&bucket=gemini");
  assert.equal(gemini.status, 200);
  const geminiBody = gemini.body as SelectionOk;
  assert.equal(geminiBody.ok, true);
  assert.equal(geminiBody.account.alias, "alpha");
  assert.equal(geminiBody.bucket, "gemini");
  assert.equal(geminiBody.interface, "acp");
  assert.equal(geminiBody.policy, "auto");
  assert.equal(geminiBody.reason, "auto_below_reserve");
  assert.equal(geminiBody.effectiveRemainingPct, 5.75);
  assert.equal(typeof geminiBody.account.homePath, "string");

  const auto = await select(harness, "interface=acp&bucket=auto");
  assert.equal((auto.body as SelectionOk).bucket, "gemini");
  assert.equal((auto.body as SelectionOk).account.alias, "alpha");

  const thirdParty = await select(harness, "interface=acp&bucket=auto&model=claude-opus-5-5");
  const thirdPartyBody = thirdParty.body as SelectionFailure;
  assert.equal(thirdPartyBody.ok, false);
  assert.equal(thirdPartyBody.reason, "all_exhausted");
  assert.equal(thirdPartyBody.retryAfterMs !== null && thirdPartyBody.retryAfterMs > 0, true);

  assert.equal((await select(harness, "bucket=not-a-bucket")).status, 400);
  assert.equal((await select(harness, "bucket=gemini&model=--bad")).status, 400);

  assert.equal(await postAcpEvent(harness, { event: "session_start", sessionId: "sess-1", accountId: "acc-alpha" }), 202);
  assert.equal(await alphaConcurrency(harness), 1);
  assert.equal(await postAcpEvent(harness, { event: "session_start", sessionId: "sess-2", accountId: "acc-alpha" }), 202);
  assert.equal(await postAcpEvent(harness, { event: "session_start", sessionId: "sess-2", accountId: "acc-alpha" }), 202);
  assert.equal(await alphaConcurrency(harness), 2, "duplicate session_start events must be idempotent");

  const atCapacity = await select(harness, "interface=acp&bucket=gemini");
  assert.equal((atCapacity.body as SelectionOk).account.alias, "beta");

  assert.equal(await postAcpEvent(harness, { event: "session_end", sessionId: "sess-1", accountId: "acc-alpha" }), 202);
  assert.equal(await alphaConcurrency(harness), 1);
  const afterOneEnds = await select(harness, "interface=acp&bucket=gemini");
  assert.equal((afterOneEnds.body as SelectionOk).account.alias, "beta", "auto prefers lower active concurrency");

  assert.equal(await postAcpEvent(harness, { event: "exit_status", sessionId: "sess-2", accountId: "acc-alpha", exitCode: 0 }), 202);
  assert.equal(await alphaConcurrency(harness), 0);
  assert.equal(await postAcpEvent(harness, { event: "session_start", sessionId: "sess-3", accountId: "acc-alpha" }), 202);
  assert.equal(await postAcpEvent(harness, { event: "exit_status", sessionId: "sess-3", accountId: "acc-alpha", exitCode: 7 }), 202);
  assert.equal(await alphaConcurrency(harness), 0);

  const logsResponse = await harness.http("/api/logs?interface=acp&limit=20");
  assert.equal(logsResponse.status, 200);
  const logs = (logsResponse.body as { logs: AcpLogEntry[] }).logs;
  assert.equal(logs.length, 3, "only clean completion rows are recorded, never acp_started rows");
  assert.deepEqual(logs.map((log) => log.status), ["error", "success", "error"]);
  assert.equal(logs[0].error, "ACP exited with code 7.");
  assert.equal(logs[0].interface, "acp");
  assert.equal(logs[0].accountAlias, "alpha");
  assert.deepEqual(logs.slice(1).map((log) => log.error), [null, null]);

  assert.equal(await postAcpEvent(harness, { event: "session_start", accountId: "acc-alpha" }), 400);
  assert.equal(await postAcpEvent(harness, { event: "something_else", sessionId: "x" }), 400);
  assert.equal((await harness.http("/api/events/acp", { method: "POST", body: "not-an-object" })).status, 400);

  const settings = await harness.http("/api/settings", {
    method: "PATCH",
    body: { strategy: "highest_remaining", maxConcurrentPerAccount: 1 },
  });
  assert.equal(settings.status, 200);
  const highest = await select(harness, "interface=acp&bucket=gemini");
  const highestBody = highest.body as SelectionOk;
  assert.equal(highestBody.ok, true);
  assert.equal(highestBody.policy, "highest_remaining");
  assert.equal(highestBody.reason, "highest_remaining");
  assert.equal(highestBody.account.alias, "alpha");
  assert.equal(await postAcpEvent(harness, { event: "session_start", sessionId: "sess-h1", accountId: "acc-alpha" }), 202);
  const capped = await select(harness, "interface=acp&bucket=gemini");
  assert.equal((capped.body as SelectionOk).account.alias, "beta");
  assert.equal(await postAcpEvent(harness, { event: "session_end", sessionId: "sess-h1", accountId: "acc-alpha" }), 202);

  const overview = await harness.http("/api/overview");
  assert.equal((overview.body as { activeRequests: number }).activeRequests, 0);
});

test("ACP routing: empty gateway reports no_accounts clearly", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    const response = await select(harness, "interface=acp&bucket=gemini");
    assert.equal(response.status, 200);
    const body = response.body as SelectionFailure;
    assert.equal(body.ok, false);
    assert.equal(body.reason, "no_accounts");
    assert.equal(body.retryAfterMs, null);
  } finally {
    await harness.close();
  }
});
