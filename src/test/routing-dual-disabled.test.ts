import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuotaSnapshot, QuotaWindow } from "../core/types.js";
import { successStreamEvents } from "./fakes.js";
import { createTestHarness, seedAccount } from "./server-harness.js";

function quotaWith3p(thirdParty5h: QuotaWindow, thirdPartyWeekly: QuotaWindow): QuotaSnapshot {
  const gemini: QuotaWindow = { remainingPct: 50, resetAt: null, disabled: false };
  return {
    gemini5h: gemini,
    geminiWeekly: gemini,
    thirdParty5h,
    thirdPartyWeekly,
    fetchedAt: new Date().toISOString(),
  };
}

test("E2E routing: Claude 3P skips a dual-disabled unsupported account and uses the 3P-capable account", async () => {
  const harness = await createTestHarness({ seedDefaultAccounts: false });
  try {
    const unsupported = seedAccount(harness, "unsupported");
    const capable = seedAccount(harness, "claude-capable");
    const store = harness.gateway.context.store;
    store.updateAccount(unsupported.account.id, {
      quota: quotaWith3p(
        { remainingPct: 100, resetAt: null, disabled: true },
        { remainingPct: 100, resetAt: null, disabled: true },
      ),
    });
    store.updateAccount(capable.account.id, {
      quota: quotaWith3p(
        { remainingPct: 60, resetAt: null, disabled: false },
        { remainingPct: 80, resetAt: null, disabled: false },
      ),
    });
    harness.configure({
      unsupported: { autoAuth: true, print: { events: successStreamEvents(["wrong account"]) } },
      "claude-capable": { autoAuth: true, print: { events: successStreamEvents(["claude reply"]) } },
    });

    const accounts = await harness.http("/api/accounts");
    const views = (accounts.body as {
      accounts: { alias: string; effectiveRemaining: { thirdParty: number | null } }[];
    }).accounts;
    assert.equal(views.find((account) => account.alias === "unsupported")?.effectiveRemaining.thirdParty, 0);
    assert.equal(views.find((account) => account.alias === "claude-capable")?.effectiveRemaining.thirdParty, 60);

    const response = await harness.http("/v1/chat/completions", {
      method: "POST",
      body: { model: "claude-opus-5-5", messages: [{ role: "user", content: "Use Claude" }] },
    });
    assert.equal(response.status, 200);
    const body = response.body as { choices: { message: { content: string } }[] };
    assert.equal(body.choices[0].message.content, "claude reply");
    const calls = harness.printCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].home, "claude-capable");
    const logs = await harness.http("/api/logs?limit=5");
    const latest = (logs.body as { logs: { bucket: string; accountAlias: string; status: string }[] }).logs[0];
    assert.equal(latest.bucket, "3p");
    assert.equal(latest.accountAlias, "claude-capable");
    assert.equal(latest.status, "success");
  } finally {
    await harness.close();
  }
});
