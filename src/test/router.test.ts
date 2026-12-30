import assert from "node:assert/strict";
import { test } from "node:test";
import { computeEffectiveRemainingPct, selectAccount } from "../core/router.js";
import type {
  Account,
  AccountStatus,
  QuotaSnapshot,
  QuotaWindow,
  RouterInput,
} from "../core/types.js";

const NOW_MS = Date.UTC(2026, 11, 26, 12, 0, 0);
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

function iso(offsetMs: number): string {
  return new Date(NOW_MS + offsetMs).toISOString();
}

function windowAt(
  remainingPct: number,
  resetOffsetMs: number = HOUR_MS,
  disabled: boolean = false,
): QuotaWindow {
  return { remainingPct, resetAt: disabled && resetOffsetMs === 0 ? null : iso(resetOffsetMs), disabled };
}

function makeQuota(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    gemini5h: windowAt(80),
    geminiWeekly: windowAt(90),
    thirdParty5h: windowAt(70),
    thirdPartyWeekly: windowAt(75),
    fetchedAt: iso(0),
    ...overrides,
  };
}

function makeAccount(id: string, priority: number, quota: QuotaSnapshot | null, overrides: Partial<Account> = {}): Account {
  return {
    id,
    alias: id,
    email: null,
    planLabel: null,
    mode: "isolated",
    homePath: `/tmp/agy-gateway-test/accounts/${id}`,
    proxyUrl: null,
    priority,
    status: "ok",
    statusReason: null,
    cooldownUntil: null,
    cooldownStartedAt: null,
    quota,
    createdAt: iso(0),
    updatedAt: iso(0),
    lastUsedAt: null,
    lastRefreshAt: null,
    lastError: null,
    requestCount: 0,
    ...overrides,
  };
}

function makeInput(accounts: readonly Account[], overrides: Partial<RouterInput> = {}): RouterInput {
  return {
    accounts,
    activeConcurrency: new Map<string, number>(),
    bucket: "gemini",
    policy: "fill_first",
    reservePct: 10,
    maxConcurrentPerAccount: 2,
    nowMs: NOW_MS,
    excludeAccountIds: new Set<string>(),
    ...overrides,
  };
}

test("fill_first selects by priority ASC then createdAt ASC and reports the reason", () => {
  const older = makeAccount("older", 10, makeQuota(), { createdAt: iso(-2000) });
  const newer = makeAccount("newer", 10, makeQuota(), { createdAt: iso(-1000) });
  const lowerPriority = makeAccount("lower", 20, makeQuota({ gemini5h: windowAt(100), geminiWeekly: windowAt(100) }));
  const result = selectAccount(makeInput([lowerPriority, newer, older]));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.account.id, "older");
    assert.equal(result.reason, "fill_first_reserve");
    assert.equal(result.effectiveRemainingPct, 80);
    assert.equal(result.bucket, "gemini");
    assert.equal(result.unknownQuota, false);
  }
});

test("fill_first skips accounts below reservePct and uses the first account at or above the floor", () => {
  const low = makeAccount("low", 10, makeQuota({ gemini5h: windowAt(9.99), geminiWeekly: windowAt(80) }));
  const boundary = makeAccount("boundary", 20, makeQuota({ gemini5h: windowAt(10), geminiWeekly: windowAt(80) }));
  const high = makeAccount("high", 30, makeQuota({ gemini5h: windowAt(95), geminiWeekly: windowAt(95) }));
  const result = selectAccount(makeInput([low, boundary, high], { reservePct: 10 }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.account.id, "boundary");
    assert.equal(result.reason, "fill_first_reserve");
  }
});

test("fill_first falls back to highest remaining when every healthy account is below reservePct", () => {
  const priorityLeader = makeAccount("priority-leader", 10, makeQuota({ gemini5h: windowAt(6), geminiWeekly: windowAt(50) }));
  const bestRemaining = makeAccount("best-remaining", 20, makeQuota({ gemini5h: windowAt(12), geminiWeekly: windowAt(4) }));
  const result = selectAccount(makeInput([priorityLeader, bestRemaining], { reservePct: 10 }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.account.id, "priority-leader");
    assert.equal(result.reason, "fill_first_below_reserve");
    assert.equal(result.effectiveRemainingPct, 6);
  }
  const clearlyHigher = makeAccount("clearly-higher", 30, makeQuota({ gemini5h: windowAt(30), geminiWeekly: windowAt(8) }));
  const secondResult = selectAccount(makeInput([priorityLeader, bestRemaining, clearlyHigher], { reservePct: 10 }));
  assert.equal(secondResult.ok, true);
  if (secondResult.ok) {
    assert.equal(secondResult.account.id, "clearly-higher");
    assert.equal(secondResult.reason, "fill_first_below_reserve");
  }
});

test("highest_remaining picks the largest effective remaining percentage with priority tie-breaks", () => {
  const lowPriority = makeAccount("low-priority", 30, makeQuota({ gemini5h: windowAt(40), geminiWeekly: windowAt(95) }));
  const firstTie = makeAccount("first-tie", 10, makeQuota({ gemini5h: windowAt(55), geminiWeekly: windowAt(45) }));
  const secondTie = makeAccount("second-tie", 20, makeQuota({ gemini5h: windowAt(45), geminiWeekly: windowAt(60) }));
  const result = selectAccount(
    makeInput([lowPriority, secondTie, firstTie], { policy: "highest_remaining", reservePct: 99 }),
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.account.id, "first-tie");
    assert.equal(result.reason, "highest_remaining");
    assert.equal(result.effectiveRemainingPct, 45);
  }
});

test("unknown quota snapshots rank below known positive accounts but remain usable", () => {
  const unknown = makeAccount("unknown", 1, null);
  const knownPositive = makeAccount("known-positive", 50, makeQuota({ gemini5h: windowAt(30), geminiWeekly: windowAt(30) }));
  const knownZero = makeAccount("known-zero", 2, makeQuota({ gemini5h: windowAt(0), geminiWeekly: windowAt(0) }));

  const fillResult = selectAccount(makeInput([unknown, knownPositive]));
  assert.equal(fillResult.ok, true);
  if (fillResult.ok) {
    assert.equal(fillResult.account.id, "known-positive");
    assert.equal(fillResult.unknownQuota, false);
  }
  const highestResult = selectAccount(makeInput([unknown, knownPositive], { policy: "highest_remaining" }));
  assert.equal(highestResult.ok, true);
  if (highestResult.ok) {
    assert.equal(highestResult.account.id, "known-positive");
  }
  const fallbackResult = selectAccount(makeInput([unknown, knownZero], { policy: "highest_remaining" }));
  assert.equal(fallbackResult.ok, true);
  if (fallbackResult.ok) {
    assert.equal(fallbackResult.account.id, "unknown");
    assert.equal(fallbackResult.unknownQuota, true);
    assert.equal(fallbackResult.effectiveRemainingPct, null);
    assert.equal(fallbackResult.reason, "unknown_quota_fallback");
  }
});

test("enforces maxConcurrentPerAccount and skips accounts at the cap", () => {
  const first = makeAccount("first", 10, makeQuota());
  const second = makeAccount("second", 20, makeQuota());
  const atCap = selectAccount(
    makeInput([first, second], {
      activeConcurrency: new Map([["first", 2]]),
      maxConcurrentPerAccount: 2,
    }),
  );
  assert.equal(atCap.ok, true);
  if (atCap.ok) {
    assert.equal(atCap.account.id, "second");
  }
  const allAtCap = selectAccount(
    makeInput([first, second], {
      activeConcurrency: new Map([["first", 2], ["second", 5]]),
      maxConcurrentPerAccount: 2,
    }),
  );
  assert.equal(allAtCap.ok, false);
  if (!allAtCap.ok) {
    assert.equal(allAtCap.reason, "all_at_capacity");
    assert.equal(allAtCap.retryAfterMs, null);
  }
  const oneSlot = selectAccount(
    makeInput([first, second], {
      activeConcurrency: new Map([["first", 1]]),
      maxConcurrentPerAccount: 2,
    }),
  );
  assert.equal(oneSlot.ok, true);
  if (oneSlot.ok) {
    assert.equal(oneSlot.account.id, "first");
  }
});

test("cooldown expiry uses the injected clock without sleeping", () => {
  const cooling = makeAccount("cooling", 10, makeQuota(), { cooldownUntil: iso(15 * MINUTE_MS) });
  const available = makeAccount("available", 20, makeQuota());
  const duringCooldown = selectAccount(makeInput([cooling, available]));
  assert.equal(duringCooldown.ok, true);
  if (duringCooldown.ok) {
    assert.equal(duringCooldown.account.id, "available");
  }
  const onlyCooling = selectAccount(makeInput([cooling]));
  assert.equal(onlyCooling.ok, false);
  if (!onlyCooling.ok) {
    assert.equal(onlyCooling.reason, "all_cooling_down");
    assert.equal(onlyCooling.retryAfterMs, 15 * MINUTE_MS);
  }
  const afterExpiry = selectAccount(makeInput([cooling], { nowMs: NOW_MS + 15 * MINUTE_MS + 1 }));
  assert.equal(afterExpiry.ok, true);
  if (afterExpiry.ok) {
    assert.equal(afterExpiry.account.id, "cooling");
  }
  const atBoundary = selectAccount(makeInput([cooling], { nowMs: NOW_MS + 15 * MINUTE_MS }));
  assert.equal(atBoundary.ok, true);
});

test("disabled 5h window with 0% weekly is exhausted for the 3p bucket only", () => {
  const quota = makeQuota({
    thirdParty5h: { remainingPct: 100, resetAt: null, disabled: true },
    thirdPartyWeekly: windowAt(0, 5 * MINUTE_MS),
  });
  const account = makeAccount("mixed", 10, quota);
  assert.equal(computeEffectiveRemainingPct(quota, "3p"), 0);
  assert.equal(computeEffectiveRemainingPct(quota, "gemini"), 80);

  const gemini = selectAccount(makeInput([account], { bucket: "gemini" }));
  assert.equal(gemini.ok, true);
  if (gemini.ok) {
    assert.equal(gemini.account.id, "mixed");
  }
  const thirdParty = selectAccount(makeInput([account], { bucket: "3p" }));
  assert.equal(thirdParty.ok, false);
  if (!thirdParty.ok) {
    assert.equal(thirdParty.reason, "all_exhausted");
    assert.equal(thirdParty.retryAfterMs, 5 * MINUTE_MS);
  }
  const auto = selectAccount(makeInput([account], { bucket: "auto" }));
  assert.equal(auto.ok, true);
  if (auto.ok) {
    assert.equal(auto.bucket, "gemini");
  }
});

test("all-exhausted failure reports the earliest future reset across accounts and bucket windows", () => {
  const first = makeAccount(
    "first",
    10,
    makeQuota({
      gemini5h: windowAt(0, 2 * HOUR_MS),
      geminiWeekly: windowAt(0, 40 * MINUTE_MS),
    }),
  );
  const second = makeAccount(
    "second",
    20,
    makeQuota({
      gemini5h: windowAt(0, 10 * MINUTE_MS),
      geminiWeekly: windowAt(0, HOUR_MS),
    }),
  );
  const exhausted = selectAccount(makeInput([first, second]));
  assert.equal(exhausted.ok, false);
  if (!exhausted.ok) {
    assert.equal(exhausted.reason, "all_exhausted");
    assert.equal(exhausted.retryAfterMs, 10 * MINUTE_MS);
  }
  const noReset = makeAccount(
    "no-reset",
    10,
    makeQuota({ gemini5h: windowAt(0, -MINUTE_MS), geminiWeekly: windowAt(0, -MINUTE_MS) }),
  );
  const unknownRetry = selectAccount(makeInput([noReset]));
  assert.equal(unknownRetry.ok, false);
  if (!unknownRetry.ok) {
    assert.equal(unknownRetry.reason, "all_exhausted");
    assert.equal(unknownRetry.retryAfterMs, null);
  }
});

test("failover exclusions remove failed accounts and report no_accounts when everything is excluded", () => {
  const first = makeAccount("first", 10, makeQuota({ gemini5h: windowAt(95), geminiWeekly: windowAt(95) }));
  const second = makeAccount("second", 20, makeQuota({ gemini5h: windowAt(40), geminiWeekly: windowAt(40) }));
  const failedOver = selectAccount(makeInput([first, second], { excludeAccountIds: new Set(["first"]) }));
  assert.equal(failedOver.ok, true);
  if (failedOver.ok) {
    assert.equal(failedOver.account.id, "second");
  }
  const none = selectAccount(makeInput([first, second], { excludeAccountIds: new Set(["first", "second"]) }));
  assert.equal(none.ok, false);
  if (!none.ok) {
    assert.equal(none.reason, "no_accounts");
    assert.equal(none.retryAfterMs, null);
  }
});

test("filters paused, disabled, needs_login, tos_error, and error accounts", () => {
  const statuses: readonly AccountStatus[] = ["paused", "disabled", "needs_login", "tos_error", "error"];
  const accounts = statuses.map((status, index) => makeAccount(`blocked-${status}`, index, makeQuota(), { status }));
  const blocked = selectAccount(makeInput(accounts));
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.reason, "no_eligible_accounts");
  }
  const healthy = makeAccount("healthy", 50, makeQuota());
  const picked = selectAccount(makeInput([...accounts, healthy]));
  assert.equal(picked.ok, true);
  if (picked.ok) {
    assert.equal(picked.account.id, "healthy");
  }
  const empty = selectAccount(makeInput([]));
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.reason, "no_accounts");
  }
});

test("computeEffectiveRemainingPct handles disabled windows, minimums, and clamping", () => {
  assert.equal(computeEffectiveRemainingPct(null, "gemini"), null);
  const mixed = makeQuota({
    gemini5h: { remainingPct: 100, resetAt: null, disabled: true },
    geminiWeekly: windowAt(55),
    thirdParty5h: windowAt(33),
    thirdPartyWeekly: { remainingPct: 100, resetAt: null, disabled: true },
  });
  assert.equal(computeEffectiveRemainingPct(mixed, "gemini"), 55);
  assert.equal(computeEffectiveRemainingPct(mixed, "3p"), 33);
  const bothDisabled = makeQuota({
    gemini5h: { remainingPct: 100, resetAt: null, disabled: true },
    geminiWeekly: { remainingPct: 100, resetAt: null, disabled: true },
  });
  assert.equal(computeEffectiveRemainingPct(bothDisabled, "gemini"), 0);
  const clamped = makeQuota({ gemini5h: windowAt(120), geminiWeekly: windowAt(-3) });
  assert.equal(computeEffectiveRemainingPct(clamped, "gemini"), 0);
});

test("dual-disabled 3p bucket is unsupported (0%) and Claude routes to a 3p-capable account", () => {
  const unsupported = makeAccount(
    "dual-disabled",
    10,
    makeQuota({
      thirdParty5h: { remainingPct: 100, resetAt: null, disabled: true },
      thirdPartyWeekly: { remainingPct: 100, resetAt: null, disabled: true },
    }),
  );
  const supported = makeAccount(
    "claude-capable",
    20,
    makeQuota({
      thirdParty5h: windowAt(60),
      thirdPartyWeekly: windowAt(80),
    }),
  );
  assert.equal(computeEffectiveRemainingPct(unsupported.quota, "3p"), 0);
  const selected = selectAccount(makeInput([unsupported, supported], { bucket: "3p" }));
  assert.equal(selected.ok, true);
  if (selected.ok) {
    assert.equal(selected.account.id, "claude-capable");
    assert.equal(selected.effectiveRemainingPct, 60);
  }
  const autoSelected = selectAccount(makeInput([unsupported, supported], { bucket: "auto" }));
  assert.equal(autoSelected.ok, true);
  if (autoSelected.ok) {
    assert.equal(autoSelected.bucket, "gemini");
    assert.equal(autoSelected.account.id, "dual-disabled");
  }
  const onlyUnsupported = selectAccount(makeInput([unsupported], { bucket: "3p" }));
  assert.equal(onlyUnsupported.ok, false);
  if (!onlyUnsupported.ok) {
    assert.equal(onlyUnsupported.reason, "all_exhausted");
  }
});
