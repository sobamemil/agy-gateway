import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AccountBody } from "./chat-helpers.js";
import { createTestHarness, makeCreateAccountInput, seedAccount } from "./server-harness.js";

const harnessPromise = createTestHarness();

after(async () => {
  await (await harnessPromise).close();
});

test("management: refresh-one and refresh-all call login/status and usage exactly once per account", async () => {
  const harness = await harnessPromise;
  harness.configure({ alpha: { autoAuth: true }, beta: { autoAuth: true } });
  const one = await harness.http("/api/accounts/acc-alpha/refresh", { method: "POST" });
  assert.equal(one.status, 200);
  const body = one.body as { ok: boolean; account: AccountBody["account"]; error: string | null };
  assert.equal(body.ok, true);
  assert.equal(body.error, null);
  assert.equal(body.account.status, "ok");
  assert.notEqual(body.account.quota, null);
  assert.equal(body.account.effectiveRemaining.gemini, 5.75);
  assert.equal(typeof body.account.lastRefreshAt, "string");

  const all = await harness.http("/api/accounts/refresh-all", { method: "POST" });
  assert.equal(all.status, 200);
  const allBody = all.body as { ok: boolean; results: { ok: boolean }[]; accounts: AccountBody["account"][] };
  assert.equal(allBody.ok, true);
  assert.equal(allBody.results.length, 2);
  assert.equal(allBody.results.every((result) => result.ok), true);
  assert.equal(allBody.accounts.length, 2);

  const calls = harness.fake.readCalls();
  assert.equal(calls.filter((call) => call.args[0] === "login" && call.args[1] === "--status").length, 3);
  assert.equal(calls.filter((call) => call.args[0] === "usage" && call.args[1] === "--json").length, 3);
});

test("management: atomic priority reorder validates exact id coverage", async () => {
  const harness = await harnessPromise;
  const reordered = await harness.http("/api/accounts/reorder", {
    method: "PUT",
    body: { ids: ["acc-beta", "acc-alpha"] },
  });
  assert.equal(reordered.status, 200);
  const body = reordered.body as { ok: boolean; accounts: AccountBody["account"][] };
  assert.equal(body.ok, true);
  assert.deepEqual(body.accounts.map((account) => account.alias), ["beta", "alpha"]);
  assert.deepEqual(body.accounts.map((account) => account.id), ["acc-beta", "acc-alpha"]);

  const missing = await harness.http("/api/accounts/reorder", { method: "PUT", body: { ids: ["acc-beta"] } });
  assert.equal(missing.status, 400);
  const duplicate = await harness.http("/api/accounts/reorder", {
    method: "PUT",
    body: { ids: ["acc-beta", "acc-beta"] },
  });
  assert.equal(duplicate.status, 400);
  const invalid = await harness.http("/api/accounts/reorder", { method: "PUT", body: { ids: "nope" } });
  assert.equal(invalid.status, 400);
  const afterInvalid = await harness.http("/api/accounts");
  assert.deepEqual(
    (afterInvalid.body as { accounts: AccountBody["account"][] }).accounts.map((account) => account.id),
    ["acc-beta", "acc-alpha"],
  );

  const restored = await harness.http("/api/accounts/reorder", {
    method: "PUT",
    body: { ids: ["acc-alpha", "acc-beta"] },
  });
  assert.equal(restored.status, 200);
});

test("management: PATCH renames, pauses, rejects conflicts, and resume clears cooldown", async () => {
  const harness = await harnessPromise;
  const paused = await harness.http("/api/accounts/acc-alpha", {
    method: "PATCH",
    body: { alias: "alpha-renamed", status: "paused" },
  });
  assert.equal(paused.status, 200);
  const pausedBody = paused.body as AccountBody;
  assert.equal(pausedBody.account.alias, "alpha-renamed");
  assert.equal(pausedBody.account.status, "paused");
  assert.equal(pausedBody.account.statusReason, "Paused by user.");
  const selectWhilePaused = await harness.http("/api/router/select?interface=acp&bucket=gemini");
  assert.equal((selectWhilePaused.body as { account: { id: string } }).account.id, "acc-beta");

  const conflict = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { alias: "beta" } });
  assert.equal(conflict.status, 409);
  const badStatus = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { status: "needs_login" } });
  assert.equal(badStatus.status, 400);
  const badProxy = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { proxyUrl: "ftp://x" } });
  assert.equal(badProxy.status, 400);
  const empty = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: {} });
  assert.equal(empty.status, 400);

  const resumed = await harness.http("/api/accounts/acc-alpha", {
    method: "PATCH",
    body: { alias: "alpha", status: "ok" },
  });
  assert.equal(resumed.status, 200);
  const resumedBody = resumed.body as AccountBody;
  assert.equal(resumedBody.account.alias, "alpha");
  assert.equal(resumedBody.account.status, "ok");
  assert.equal(resumedBody.account.cooldownUntil, null);
  assert.equal(resumedBody.account.lastError, null);
  assert.equal((await harness.http("/api/accounts/missing-id")).status, 404);
});

test("management: DELETE removes validated isolated homes and preserves host home for tampered rows", async () => {
  const harness = await harnessPromise;
  const gamma = seedAccount(harness, "gamma");
  writeFileSync(join(gamma.homePath, "session-marker.txt"), "delete me\n");
  const deleted = await harness.http("/api/accounts/acc-gamma", { method: "DELETE" });
  assert.equal(deleted.status, 200);
  const deletedBody = deleted.body as { ok: boolean; removedHome: boolean; preservedHostHome: boolean };
  assert.equal(deletedBody.ok, true);
  assert.equal(deletedBody.removedHome, true);
  assert.equal(deletedBody.preservedHostHome, false);
  assert.equal(existsSync(gamma.homePath), false);
  assert.equal((await harness.http("/api/accounts/acc-gamma")).status, 404);

  const betaHome = harness.gateway.context.store.getAccount("acc-beta")?.homePath ?? "";
  harness.gateway.context.store.addAccount(
    makeCreateAccountInput({ id: "acc-shared", alias: "shared", homePath: betaHome, mode: "isolated" }),
  );
  const sharedDelete = await harness.http("/api/accounts/acc-shared", { method: "DELETE" });
  assert.equal(sharedDelete.status, 409);
  assert.equal((sharedDelete.body as { code: string }).code, "unsafe_home");
  assert.equal(existsSync(betaHome), true);
  assert.equal((await harness.http("/api/accounts/acc-beta")).status, 200);

  harness.gateway.context.store.addAccount(
    makeCreateAccountInput({ id: "acc-tampered", alias: "tampered", homePath: harness.hostHome, mode: "isolated" }),
  );
  const tampered = await harness.http("/api/accounts/acc-tampered", { method: "DELETE" });
  assert.equal(tampered.status, 200);
  const tamperedBody = tampered.body as { preservedHostHome: boolean; removedHome: boolean };
  assert.equal(tamperedBody.preservedHostHome, true);
  assert.equal(tamperedBody.removedHome, false);
  assert.equal(existsSync(harness.hostHome), true);
  assert.equal((await harness.http("/api/accounts/acc-tampered")).status, 404);
});

test("management: settings validate, persist, and reject out-of-range or unknown keys", async () => {
  const harness = await harnessPromise;
  const initial = await harness.http("/api/settings");
  assert.equal(initial.status, 200);
  const initialBody = initial.body as {
    settings: { strategy: string; reservePct: number; maxConcurrentPerAccount: number; defaultCooldownMin: number; usagePollIntervalSec: number };
  };
  assert.deepEqual(initialBody.settings, {
    strategy: "fill_first",
    reservePct: 10,
    maxConcurrentPerAccount: 2,
    defaultCooldownMin: 15,
    usagePollIntervalSec: 300,
    preferEarlierReset: true,
    stickyCacheEnabled: true,
    stickyCacheTtlMin: 30,
    warmServerEnabled: true,
    streamIdleTimeoutSec: 180,
  });
  const patched = await harness.http("/api/settings", {
    method: "PATCH",
    body: { strategy: "highest_remaining", reservePct: 25 },
  });
  assert.equal(patched.status, 200);
  const patchedBody = patched.body as { ok: boolean; settings: { strategy: string; reservePct: number } };
  assert.equal(patchedBody.ok, true);
  assert.equal(patchedBody.settings.strategy, "highest_remaining");
  assert.equal(patchedBody.settings.reservePct, 25);
  const reread = await harness.http("/api/settings");
  assert.deepEqual((reread.body as { settings: typeof initialBody.settings }).settings, {
    strategy: "highest_remaining",
    reservePct: 25,
    maxConcurrentPerAccount: 2,
    defaultCooldownMin: 15,
    usagePollIntervalSec: 300,
    preferEarlierReset: true,
    stickyCacheEnabled: true,
    stickyCacheTtlMin: 30,
    warmServerEnabled: true,
    streamIdleTimeoutSec: 180,
  });
});

test("management: settings reject invalid values and persist extended flags", async () => {
  const harness = await harnessPromise;
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { reservePct: 101 } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { unknownKey: true } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { usagePollIntervalSec: 1 } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { maxConcurrentPerAccount: 1.5 } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { streamIdleTimeoutSec: 29 } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { streamIdleTimeoutSec: 1801 } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { stickyCacheTtlMin: 4 } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { stickyCacheTtlMin: 241 } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { stickyCacheEnabled: "yes" } })).status, 400);
  assert.equal((await harness.http("/api/settings", { method: "PATCH", body: { strategy: "random" } })).status, 400);
  const extended = await harness.http("/api/settings", {
    method: "PATCH",
    body: {
      strategy: "reset_drain",
      preferEarlierReset: false,
      stickyCacheEnabled: false,
      stickyCacheTtlMin: 60,
      warmServerEnabled: false,
      streamIdleTimeoutSec: 90,
    },
  });
  assert.equal(extended.status, 200);
  const extendedBody = extended.body as {
    settings: {
      strategy: string;
      preferEarlierReset: boolean;
      stickyCacheEnabled: boolean;
      stickyCacheTtlMin: number;
      warmServerEnabled: boolean;
      streamIdleTimeoutSec: number;
    };
  };
  assert.equal(extendedBody.settings.strategy, "reset_drain");
  assert.equal(extendedBody.settings.preferEarlierReset, false);
  assert.equal(extendedBody.settings.stickyCacheEnabled, false);
  assert.equal(extendedBody.settings.stickyCacheTtlMin, 60);
  assert.equal(extendedBody.settings.warmServerEnabled, false);
  assert.equal(extendedBody.settings.streamIdleTimeoutSec, 90);
  assert.equal((await harness.http("/api/settings", { method: "DELETE" })).status, 405);
});
