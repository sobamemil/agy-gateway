import assert from "node:assert/strict";
import { test } from "node:test";
import { computeCooldownMs, selectAccount } from "../core/router.js";
import type { Account, QuotaSnapshot, QuotaWindow, RouterInput } from "../core/types.js";

const NOW_MS = Date.UTC(2026, 11, 26, 12, 0, 0);
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

function iso(offsetMs: number): string {
  return new Date(NOW_MS + offsetMs).toISOString();
}

function windowAt(remainingPct: number, resetOffsetMs: number = HOUR_MS, disabled: boolean = false): QuotaWindow {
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

test("reset_drain harvests the account with the soonest weekly reset before fuller later-resetting accounts", () => {
  const fullerLater = makeAccount(
    "fuller-later",
    10,
    makeQuota({
      gemini5h: windowAt(90, 10 * HOUR_MS),
      geminiWeekly: windowAt(90, 10 * HOUR_MS),
    }),
  );
  const soonerWeekly = makeAccount(
    "sooner-weekly",
    20,
    makeQuota({
      gemini5h: windowAt(50, 8 * HOUR_MS),
      geminiWeekly: windowAt(50, 2 * HOUR_MS),
    }),
  );
  const result = selectAccount(makeInput([fullerLater, soonerWeekly], { policy: "reset_drain" }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.account.id, "sooner-weekly");
    assert.equal(result.reason, "reset_drain");
    assert.equal(result.effectiveRemainingPct, 50);
  }
  const weeklyMissing = makeAccount(
    "weekly-missing",
    30,
    makeQuota({
      gemini5h: windowAt(60, 30 * MINUTE_MS),
      geminiWeekly: { remainingPct: 60, resetAt: null, disabled: false },
    }),
  );
  const fallback = selectAccount(makeInput([fullerLater, soonerWeekly, weeklyMissing], { policy: "reset_drain" }));
  assert.equal(fallback.ok, true);
  if (fallback.ok) {
    assert.equal(fallback.account.id, "weekly-missing", "missing weekly resetAt falls back to the 5h window");
    assert.equal(fallback.reason, "reset_drain");
  }
  const belowReserve = makeAccount(
    "below-reserve",
    1,
    makeQuota({ gemini5h: windowAt(9, MINUTE_MS), geminiWeekly: windowAt(90, MINUTE_MS) }),
  );
  const stillReserve = selectAccount(makeInput([fullerLater, soonerWeekly, belowReserve], { policy: "reset_drain" }));
  assert.equal(stillReserve.ok, true);
  if (stillReserve.ok) {
    assert.equal(stillReserve.account.id, "sooner-weekly", "accounts below reservePct are not drained first");
  }
});

test("preferredAccountId sticky pinning preserves cache until the pinned account is exhausted", () => {
  const alpha = makeAccount("alpha", 10, makeQuota({ gemini5h: windowAt(80), geminiWeekly: windowAt(80) }));
  const beta = makeAccount("beta", 20, makeQuota({ gemini5h: windowAt(40), geminiWeekly: windowAt(40) }));
  const pinned = selectAccount(makeInput([alpha, beta], { preferredAccountId: "beta" }));
  assert.equal(pinned.ok, true);
  if (pinned.ok) {
    assert.equal(pinned.account.id, "beta");
    assert.equal(pinned.reason, "sticky_preferred");
  }
  // Below min(reservePct, 5) while another healthy account exists -> release the pin.
  const betaLow = makeAccount("beta", 20, makeQuota({ gemini5h: windowAt(3), geminiWeekly: windowAt(40) }));
  const released = selectAccount(makeInput([alpha, betaLow], { preferredAccountId: "beta" }));
  assert.equal(released.ok, true);
  if (released.ok) {
    assert.equal(released.account.id, "alpha");
    assert.equal(released.reason, "fill_first_reserve");
  }
  // Only the pinned account has any quota left -> keep the pin even at 3%.
  const alphaExhausted = makeAccount("alpha", 10, makeQuota({ gemini5h: windowAt(0), geminiWeekly: windowAt(0) }));
  const lonePin = selectAccount(makeInput([alphaExhausted, betaLow], { preferredAccountId: "beta" }));
  assert.equal(lonePin.ok, true);
  if (lonePin.ok) {
    assert.equal(lonePin.account.id, "beta");
    assert.equal(lonePin.reason, "sticky_preferred");
  }
  // Exhausted pinned account is never forced.
  const betaExhausted = makeAccount("beta", 20, makeQuota({ gemini5h: windowAt(0), geminiWeekly: windowAt(0) }));
  const alphaHealthy = makeAccount("alpha", 10, makeQuota({ gemini5h: windowAt(50), geminiWeekly: windowAt(50) }));
  const unpinned = selectAccount(makeInput([alphaHealthy, betaExhausted], { preferredAccountId: "beta" }));
  assert.equal(unpinned.ok, true);
  if (unpinned.ok) {
    assert.equal(unpinned.account.id, "alpha");
  }
  // Unknown quota on the preferred account still pins.
  const betaUnknown = makeAccount("beta", 20, null);
  const unknownPin = selectAccount(makeInput([alphaHealthy, betaUnknown], { preferredAccountId: "beta" }));
  assert.equal(unknownPin.ok, true);
  if (unknownPin.ok) {
    assert.equal(unknownPin.account.id, "beta");
    assert.equal(unknownPin.reason, "sticky_preferred");
    assert.equal(unknownPin.unknownQuota, true);
  }
});

test("fill_first with preferEarlierReset prefers sooner-resetting accounts among tied priority", () => {
  const olderLaterReset = makeAccount(
    "older-later",
    10,
    makeQuota({ gemini5h: windowAt(80, 10 * HOUR_MS), geminiWeekly: windowAt(80, 10 * HOUR_MS) }),
    { createdAt: iso(-5000) },
  );
  const newerSoonerReset = makeAccount(
    "newer-sooner",
    10,
    makeQuota({ gemini5h: windowAt(80, HOUR_MS), geminiWeekly: windowAt(80, HOUR_MS) }),
    { createdAt: iso(-1000) },
  );
  const preferred = selectAccount(makeInput([olderLaterReset, newerSoonerReset]));
  assert.equal(preferred.ok, true);
  if (preferred.ok) {
    assert.equal(preferred.account.id, "newer-sooner");
    assert.equal(preferred.reason, "fill_first_reserve");
  }
  const disabled = selectAccount(makeInput([olderLaterReset, newerSoonerReset], { preferEarlierReset: false }));
  assert.equal(disabled.ok, true);
  if (disabled.ok) {
    assert.equal(disabled.account.id, "older-later");
  }
});

test("computeCooldownMs applies progressive backoff capped at 60 minutes", () => {
  assert.equal(computeCooldownMs(1, 15), 15 * MINUTE_MS);
  assert.equal(computeCooldownMs(2, 15), 30 * MINUTE_MS);
  assert.equal(computeCooldownMs(3, 15), 60 * MINUTE_MS);
  assert.equal(computeCooldownMs(9, 15), 60 * MINUTE_MS);
  assert.equal(computeCooldownMs(1, 20), 20 * MINUTE_MS);
  assert.equal(computeCooldownMs(2, 20), 40 * MINUTE_MS);
  assert.equal(computeCooldownMs(3, 20), 60 * MINUTE_MS);
  assert.equal(computeCooldownMs(1, 60), 60 * MINUTE_MS);
  assert.equal(computeCooldownMs(0, 15), 15 * MINUTE_MS);
  // An explicit base cooldown above 60 minutes raises the cap instead of being clamped down.
  assert.equal(computeCooldownMs(1, 90), 90 * MINUTE_MS);
  assert.equal(computeCooldownMs(2, 90), 90 * MINUTE_MS);
  assert.equal(computeCooldownMs(1, 120), 120 * MINUTE_MS);
});

test("stale cooldown auto-expires when the bucket resetAt passed since the cooldown began", () => {
  const resetSinceCooldown = makeAccount(
    "reset-since",
    10,
    makeQuota({
      gemini5h: windowAt(60, -HOUR_MS),
      geminiWeekly: windowAt(60, 5 * HOUR_MS),
    }),
    {
      cooldownUntil: iso(10 * MINUTE_MS),
      updatedAt: iso(-2 * HOUR_MS),
    },
  );
  const expired = selectAccount(makeInput([resetSinceCooldown]));
  assert.equal(expired.ok, true);
  if (expired.ok) {
    assert.equal(expired.account.id, "reset-since");
  }
  // A reset that happened BEFORE the cooldown began does not clear the cooldown.
  const resetBeforeCooldown = makeAccount(
    "reset-before",
    10,
    makeQuota({
      gemini5h: windowAt(60, -HOUR_MS),
      geminiWeekly: windowAt(60, 5 * HOUR_MS),
    }),
    {
      cooldownUntil: iso(10 * MINUTE_MS),
      updatedAt: iso(-30 * MINUTE_MS),
    },
  );
  const stillCooling = selectAccount(makeInput([resetBeforeCooldown]));
  assert.equal(stillCooling.ok, false);
  if (!stillCooling.ok) {
    assert.equal(stillCooling.reason, "all_cooling_down");
    assert.equal(stillCooling.retryAfterMs, 10 * MINUTE_MS);
  }
  // Mutable updatedAt moving after the reset must not hide that the cooldown started before it.
  const unrelatedUpdateAfterReset = makeAccount(
    "cooldown-start-basis",
    10,
    makeQuota({
      gemini5h: windowAt(60, -HOUR_MS),
      geminiWeekly: windowAt(60, 5 * HOUR_MS),
    }),
    {
      cooldownUntil: iso(10 * MINUTE_MS),
      cooldownStartedAt: iso(-2 * HOUR_MS),
      updatedAt: iso(0),
    },
  );
  const resetByStart = selectAccount(makeInput([unrelatedUpdateAfterReset]));
  assert.equal(resetByStart.ok, true, "cooldownStartedAt, not updatedAt, decides stale cooldown expiry");
});
