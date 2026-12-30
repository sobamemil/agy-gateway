import assert from "node:assert/strict";
import { test } from "node:test";
import { selectAccount } from "../core/router.js";
import { validateSettingsPatch } from "../core/settings.js";
import { APP_VERSION, DEFAULT_SETTINGS, type Account, type QuotaSnapshot, type QuotaWindow, type RouterInput } from "../core/types.js";
import { settingsFromRows } from "../store/rows.js";

const NOW_MS = Date.UTC(2026, 11, 27, 12, 0, 0);
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

function iso(offsetMs: number): string {
  return new Date(NOW_MS + offsetMs).toISOString();
}

function windowAt(remainingPct: number, resetOffsetMs: number, disabled: boolean = false): QuotaWindow {
  return { remainingPct, resetAt: disabled && resetOffsetMs === 0 ? null : iso(resetOffsetMs), disabled };
}

function makeQuota(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    gemini5h: windowAt(70, 6 * HOUR_MS),
    geminiWeekly: windowAt(70, 72 * HOUR_MS),
    thirdParty5h: windowAt(70, 6 * HOUR_MS),
    thirdPartyWeekly: windowAt(70, 72 * HOUR_MS),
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
    homePath: `/tmp/agy-gateway-auto-test/${id}`,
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
    policy: "auto",
    reservePct: 10,
    maxConcurrentPerAccount: 2,
    nowMs: NOW_MS,
    excludeAccountIds: new Set<string>(),
    ...overrides,
  };
}

test("v0.7.1 defaults to auto routing and preserves backward compatibility for manual policies", () => {
  assert.equal(APP_VERSION, "0.7.1");
  assert.equal(DEFAULT_SETTINGS.strategy, "auto");
  const autoPatch = validateSettingsPatch(DEFAULT_SETTINGS, { strategy: "auto" });
  assert.equal(autoPatch.ok, true);
  if (autoPatch.ok) {
    assert.equal(autoPatch.value.strategy, "auto");
  }
  for (const legacy of ["fill_first", "reset_drain", "highest_remaining"] as const) {
    const patch = validateSettingsPatch(DEFAULT_SETTINGS, { strategy: legacy });
    assert.equal(patch.ok, true, legacy);
    if (patch.ok) {
      assert.equal(patch.value.strategy, legacy);
    }
    const restored = settingsFromRows([{ key: "strategy", value: JSON.stringify(legacy) }]);
    assert.equal(restored.strategy, legacy);
  }
  assert.equal(settingsFromRows([]).strategy, "auto");
  assert.equal(settingsFromRows([{ key: "strategy", value: '"bogus"' }]).strategy, "auto");
});

test("auto routing preserves sticky cache affinity before policy selection", () => {
  const expiring = makeAccount(
    "expiring",
    10,
    makeQuota({ gemini5h: windowAt(90, 15 * MINUTE_MS), geminiWeekly: windowAt(90, 48 * HOUR_MS) }),
  );
  const pinned = makeAccount(
    "pinned",
    50,
    makeQuota({ gemini5h: windowAt(25, 10 * HOUR_MS), geminiWeekly: windowAt(25, 96 * HOUR_MS) }),
  );
  const result = selectAccount(makeInput([expiring, pinned], { preferredAccountId: "pinned" }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.account.id, "pinned");
    assert.equal(result.reason, "sticky_preferred");
  }
});

test("auto_reset_drain drains 5h <= 60m and weekly <= 12h windows while ignoring disabled windows", () => {
  const steady = makeAccount(
    "steady",
    10,
    makeQuota({ gemini5h: windowAt(95, 4 * HOUR_MS), geminiWeekly: windowAt(95, 72 * HOUR_MS) }),
  );
  const expiring5h = makeAccount(
    "expiring-5h",
    30,
    makeQuota({ gemini5h: windowAt(30, 45 * MINUTE_MS), geminiWeekly: windowAt(80, 72 * HOUR_MS) }),
  );
  const disabledSoon = makeAccount(
    "disabled-soon",
    5,
    makeQuota({
      gemini5h: { remainingPct: 100, resetAt: iso(5 * MINUTE_MS), disabled: true },
      geminiWeekly: windowAt(80, 72 * HOUR_MS),
    }),
  );
  const fiveHourPick = selectAccount(makeInput([steady, disabledSoon, expiring5h]));
  assert.equal(fiveHourPick.ok, true);
  if (fiveHourPick.ok) {
    assert.equal(fiveHourPick.account.id, "expiring-5h");
    assert.equal(fiveHourPick.reason, "auto_reset_drain");
  }

  const expiringWeekly = makeAccount(
    "expiring-weekly",
    40,
    makeQuota({ gemini5h: windowAt(80, 4 * HOUR_MS), geminiWeekly: windowAt(40, 10 * HOUR_MS) }),
  );
  const weeklyPick = selectAccount(makeInput([steady, expiringWeekly]));
  assert.equal(weeklyPick.ok, true);
  if (weeklyPick.ok) {
    assert.equal(weeklyPick.account.id, "expiring-weekly");
    assert.equal(weeklyPick.reason, "auto_reset_drain");
  }

  const belowReserveExpiring = makeAccount(
    "below-reserve",
    1,
    makeQuota({ gemini5h: windowAt(9, 10 * MINUTE_MS), geminiWeekly: windowAt(90, 10 * MINUTE_MS) }),
  );
  const skipped = selectAccount(makeInput([belowReserveExpiring, steady]));
  assert.equal(skipped.ok, true);
  if (skipped.ok) {
    assert.equal(skipped.account.id, "steady");
    assert.equal(skipped.reason, "auto_balanced");
  }
});

test("auto_reset_drain breaks ties by lower active concurrency, higher remaining, then account order", () => {
  const busy = makeAccount(
    "busy",
    10,
    makeQuota({ gemini5h: windowAt(90, 30 * MINUTE_MS), geminiWeekly: windowAt(90, 72 * HOUR_MS) }),
  );
  const idle = makeAccount(
    "idle",
    20,
    makeQuota({ gemini5h: windowAt(40, 30 * MINUTE_MS), geminiWeekly: windowAt(90, 72 * HOUR_MS) }),
  );
  const pick = selectAccount(
    makeInput([busy, idle], { activeConcurrency: new Map([["busy", 1]]), maxConcurrentPerAccount: 2 }),
  );
  assert.equal(pick.ok, true);
  if (pick.ok) {
    assert.equal(pick.account.id, "idle");
    assert.equal(pick.reason, "auto_reset_drain");
  }

  const fuller = makeAccount(
    "fuller",
    30,
    makeQuota({ gemini5h: windowAt(70, 30 * MINUTE_MS), geminiWeekly: windowAt(90, 72 * HOUR_MS) }),
  );
  const pickFuller = selectAccount(makeInput([idle, fuller]));
  assert.equal(pickFuller.ok, true);
  if (pickFuller.ok) {
    assert.equal(pickFuller.account.id, "fuller");
    assert.equal(pickFuller.reason, "auto_reset_drain");
  }
});

test("auto_balanced combines headroom, concurrency pressure, and <= 5h reset bonus deterministically", () => {
  const busy = makeAccount(
    "busy",
    10,
    makeQuota({ gemini5h: windowAt(80, 10 * HOUR_MS), geminiWeekly: windowAt(80, 72 * HOUR_MS) }),
  );
  const idle = makeAccount(
    "idle",
    20,
    makeQuota({ gemini5h: windowAt(75, 10 * HOUR_MS), geminiWeekly: windowAt(75, 72 * HOUR_MS) }),
  );
  // busy score: 80 * (0.65 + 0.35 * 0.5) = 66, idle score: 75 * (0.65 + 0.35 * 1) = 75.
  const balanced = selectAccount(
    makeInput([busy, idle], { activeConcurrency: new Map([["busy", 1]]), maxConcurrentPerAccount: 2 }),
  );
  assert.equal(balanced.ok, true);
  if (balanced.ok) {
    assert.equal(balanced.account.id, "idle");
    assert.equal(balanced.reason, "auto_balanced");
  }

  // Reset bonus inside 5h window:
  // later: 65 * 1 + 0 = 65
  // sooner (2h left): 60 * 1 + 15 * (1 - 2/5) = 60 + 9 = 69
  const later = makeAccount(
    "later",
    10,
    makeQuota({ gemini5h: windowAt(65, 10 * HOUR_MS), geminiWeekly: windowAt(65, 72 * HOUR_MS) }),
  );
  const sooner = makeAccount(
    "sooner",
    20,
    makeQuota({ gemini5h: windowAt(60, 2 * HOUR_MS), geminiWeekly: windowAt(60, 72 * HOUR_MS) }),
  );
  const bonusPick = selectAccount(makeInput([later, sooner]));
  assert.equal(bonusPick.ok, true);
  if (bonusPick.ok) {
    assert.equal(bonusPick.account.id, "sooner");
    assert.equal(bonusPick.reason, "auto_balanced");
  }
});

test("auto falls back to below-reserve and unknown-quota tiers ordered by lower load then account order", () => {
  const belowHighLoad = makeAccount(
    "below-busy",
    10,
    makeQuota({ gemini5h: windowAt(9, 2 * HOUR_MS), geminiWeekly: windowAt(80, 72 * HOUR_MS) }),
  );
  const belowLowLoad = makeAccount(
    "below-idle",
    20,
    makeQuota({ gemini5h: windowAt(8, 2 * HOUR_MS), geminiWeekly: windowAt(80, 72 * HOUR_MS) }),
  );
  const belowPick = selectAccount(
    makeInput([belowHighLoad, belowLowLoad], {
      activeConcurrency: new Map([["below-busy", 1]]),
      maxConcurrentPerAccount: 2,
      reservePct: 15,
    }),
  );
  assert.equal(belowPick.ok, true);
  if (belowPick.ok) {
    assert.equal(belowPick.account.id, "below-idle");
    assert.equal(belowPick.reason, "auto_below_reserve");
    assert.equal(belowPick.effectiveRemainingPct, 8);
  }

  const unknownBusy = makeAccount("unknown-busy", 10, null);
  const unknownIdle = makeAccount("unknown-idle", 20, null);
  const unknownPick = selectAccount(
    makeInput([unknownBusy, unknownIdle], {
      activeConcurrency: new Map([["unknown-busy", 1]]),
      maxConcurrentPerAccount: 2,
    }),
  );
  assert.equal(unknownPick.ok, true);
  if (unknownPick.ok) {
    assert.equal(unknownPick.account.id, "unknown-idle");
    assert.equal(unknownPick.reason, "auto_unknown_quota");
    assert.equal(unknownPick.unknownQuota, true);
  }
});

test("soft capacity ranks usable accounts by turns, open sessions, quota and account order", () => {
  const accounts = [
    makeAccount("a", 1, makeQuota()),
    makeAccount("b", 2, makeQuota({ gemini5h: windowAt(25, 6 * HOUR_MS) })),
    makeAccount("empty", 0, makeQuota({ gemini5h: windowAt(0, HOUR_MS) })),
  ];
  for (const policy of ["auto", "fill_first", "reset_drain", "highest_remaining"] as const) {
    for (const [load, tabs, expected] of [[3, 0, "b"], [2, 2, "b"], [2, 1, "a"], [2, 0, "a"]] as const) {
      const result = selectAccount(makeInput(accounts, {
        policy, softConcurrency: true, activeConcurrency: new Map([["a", load], ["b", 2], ["empty", 2]]),
        openSessions: new Map([["a", tabs], ["b", 1]]),
      }));
      assert.ok(result.ok);
      assert.equal(result.reason, policy === "auto" ? "auto_soft_capacity" : "soft_capacity");
      assert.equal(result.account.id, expected);
    }
  }
});

test("open sessions break auto ties without displacing sticky accounts or earlier resets", () => {
  const openSessions = new Map([["a", 100]]);
  for (const quota of [makeQuota(), makeQuota({ gemini5h: windowAt(70, MINUTE_MS) }), null]) {
    const accounts = [makeAccount("a", 1, quota), makeAccount("b", 2, quota)];
    const pick = selectAccount(makeInput(accounts, { openSessions }));
    assert.ok(pick.ok);
    assert.equal(pick.account.id, "b");
    const sticky = selectAccount(makeInput(accounts, { openSessions, preferredAccountId: "a" }));
    assert.ok(sticky.ok);
    assert.equal(sticky.account.id, "a");
  }
  const earlier = makeAccount("a", 1, makeQuota({ gemini5h: windowAt(30, MINUTE_MS) }));
  const result = selectAccount(makeInput([earlier, makeAccount("b", 2, makeQuota())], { openSessions }));
  assert.ok(result.ok);
  assert.equal(result.account.id, "a");
});

test("soft admission skips an idle exhausted account when usable capacity is busy", () => {
  const idle = makeAccount("idle", 1, makeQuota({ gemini5h: windowAt(0, HOUR_MS) }));
  const busy = makeAccount("busy", 2, makeQuota({
    gemini5h: windowAt(80, HOUR_MS), geminiWeekly: windowAt(80, 72 * HOUR_MS),
  }));
  const activeConcurrency = new Map([["busy", 2]]);
  for (const policy of ["auto", "fill_first", "reset_drain", "highest_remaining"] as const) {
    const input = makeInput([idle, busy], { policy, activeConcurrency });
    assert.equal(selectAccount(input).reason, "all_exhausted");
    const selected = selectAccount({ ...input, softConcurrency: true });
    assert.ok(selected.ok, policy);
    assert.equal(selected.account.id, busy.id);
    assert.equal(selected.effectiveRemainingPct, 80);
    assert.equal(selected.reason, policy === "auto" ? "auto_soft_capacity" : "soft_capacity");
  }
});

test("soft admission skips an idle account with both 3p windows disabled", () => {
  const disabled = windowAt(100, 0, true);
  const idle = makeAccount("idle", 1, makeQuota({ thirdParty5h: disabled, thirdPartyWeekly: disabled }));
  const busy = makeAccount("busy", 2, makeQuota());
  const selected = selectAccount(makeInput([idle, busy], {
    bucket: "3p", softConcurrency: true, activeConcurrency: new Map([["busy", 2]]),
  }));
  assert.ok(selected.ok);
  assert.equal(selected.account.id, busy.id);
  assert.equal(selected.reason, "auto_soft_capacity");
});

test("soft admission keeps unknown quota usable and prefers a free usable account", () => {
  const idle = makeAccount("idle", 1, makeQuota({ gemini5h: windowAt(0, HOUR_MS) }));
  const unknown = makeAccount("unknown", 2, null);
  const input = makeInput([idle, unknown], { softConcurrency: true, activeConcurrency: new Map([["unknown", 2]]) });
  const fallback = selectAccount(input);
  assert.ok(fallback.ok);
  assert.equal(fallback.account.id, unknown.id);
  assert.equal(fallback.reason, "auto_soft_capacity");
  const free = makeAccount("free", 3, makeQuota());
  const normal = selectAccount({ ...input, accounts: [...input.accounts, free] });
  assert.ok(normal.ok);
  assert.equal(normal.account.id, free.id);
  assert.equal(normal.reason, "auto_balanced");
});

test("soft admission reports the earliest reset when every account is exhausted", () => {
  const accounts = [
    makeAccount("idle", 1, makeQuota({ gemini5h: windowAt(0, HOUR_MS) })),
    makeAccount("busy", 2, makeQuota({ gemini5h: windowAt(0, 10 * MINUTE_MS) })),
  ];
  const result = selectAccount(makeInput(accounts, {
    softConcurrency: true, activeConcurrency: new Map([["busy", 2]]),
  }));
  assert.ok(!result.ok);
  assert.equal(result.reason, "all_exhausted");
  assert.equal(result.retryAfterMs, 10 * MINUTE_MS);
});
