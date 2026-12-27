import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createTestHarness } from "./server-harness.js";

interface CallsKpi {
  readonly value: string;
  readonly foot: string;
}

interface LogVm {
  readonly statusKey: string;
  readonly statusLabel: string;
  readonly statusPill: string;
  readonly tokens: { readonly input: number | null; readonly output: number | null; readonly cache: number | null };
  readonly cacheReused: boolean;
}

interface AccountsKpi {
  readonly value: string;
  readonly foot: string;
}

interface ViewModelsModule {
  readonly computeAccountsKpi: (overview: unknown, accounts: readonly unknown[], accountsLoaded?: boolean) => AccountsKpi;
  readonly computeCallsKpi: (logs: readonly unknown[], logsLoaded: boolean, overview: unknown) => CallsKpi;
  readonly computeCallsSummaryKpi: (logs: readonly unknown[], logsLoaded: boolean, overview: unknown, analytics24h: unknown) => CallsKpi;
  readonly computeSavingsKpi: (analytics24h: unknown) => { readonly value: string; readonly foot: string; readonly empty: boolean };
  readonly computeCacheHitPct: (logs: readonly unknown[], logsLoaded: boolean, overview: unknown) => number | null;
  readonly buildLogVM: (log: unknown) => LogVm;
  readonly filterLogs: (logs: readonly unknown[], filter: string, query?: string) => readonly unknown[];
}

interface FormatModule {
  readonly strategyShort: (strategy: string) => string;
  readonly isStrategyMono: (strategy: string) => boolean;
  readonly formatCompactNumber: (value: number) => string;
  readonly formatUsd: (value: number) => string;
  readonly formatRelativeTime: (value: string | number, now?: number) => string;
}

interface I18nModule {
  readonly setLocale: (locale: string, opts?: { persist?: boolean }) => string;
  readonly t: (key: string) => string;
}

const i18nUrl = new URL("../../web/i18n.js", import.meta.url).href;
const viewModelsUrl = new URL("../../web/view-models.js", import.meta.url).href;
const formatUrl = new URL("../../web/format.js", import.meta.url).href;

function webSource(name: string): string {
  return readFileSync(new URL(`../../web/${name}`, import.meta.url), "utf8");
}

test("KPI #4 counts only real calls, excludes legacy ACP lifecycle rows, and reports 100% success in EN and KO", async () => {
  const i18n = (await import(i18nUrl)) as I18nModule;
  const module = (await import(viewModelsUrl)) as ViewModelsModule;
  const nowIso = new Date().toISOString();
  const logs = [
    { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "openai" },
    { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "acp" },
    { timestamp: nowIso, status: "acp_started", failoverAttempts: 0, interface: "acp" },
    { timestamp: nowIso, status: "acp_ended", failoverAttempts: 0, interface: "acp" },
    { timestamp: nowIso, status: "acp_exit", failoverAttempts: 0, interface: "acp" },
  ];
  i18n.setLocale("ko", { persist: false });
  const koKpi = module.computeCallsKpi(logs, true, null);
  assert.equal(koKpi.value, "2 / 0");
  assert.match(koKpi.foot, /성공률 100%/u);

  i18n.setLocale("en", { persist: false });
  const enKpi = module.computeCallsKpi(logs, true, null);
  assert.equal(enKpi.value, "2 / 0");
  assert.match(enKpi.foot, /Success 100%/u);

  const withError = module.computeCallsKpi(
    [
      { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "acp" },
      { timestamp: nowIso, status: "error", failoverAttempts: 1, interface: "acp" },
      { timestamp: nowIso, status: "acp_started", failoverAttempts: 0, interface: "acp" },
    ],
    true,
    null,
  );
  assert.equal(withError.value, "2 / 1");
  assert.match(withError.foot, /Success 50%/u);
});

test("Step 3 retry keeps proxyUrl in every Step 2 error result and edit preserves masked raw proxy", () => {
  const step2 = webSource("modal-add-step2.js");
  assert.equal((step2.match(/proxyUrl: state\.session\.proxyUrl/gu) ?? []).length >= 3, true);
  const step3 = webSource("modal-add-step3.js");
  assert.match(step3, /const \{ alias, proxyUrl = "" \} = state\.result;/u);
  assert.match(step3, /api\.startLogin\(alias, proxyUrl \|\| undefined\)/u);
  const edit = webSource("modal-edit.js");
  assert.match(edit, /proxyUnchanged/u);
  assert.match(edit, /\[REDACTED\]/u);
  const indexHtml = webSource("index.html");
  assert.match(indexHtml, /<use href="#i-plus">/u);
  const styles = `${webSource("styles.css")}\n${webSource("styles-views.css")}`;
  assert.match(styles, /\.callout__rest \{ color: var\(--text-2\); \}/u);
  assert.match(styles, /\.pool-meta \{ height: auto; flex-direction: column; align-items: flex-start;/u);
});

test("Strategy labels cover auto, fill_first, reset_drain, and highest_remaining in EN and KO", async () => {
  const i18n = (await import(i18nUrl)) as I18nModule;
  const format = (await import(formatUrl)) as FormatModule;
  i18n.setLocale("ko", { persist: false });
  assert.equal(format.strategyShort("auto"), "자동");
  assert.equal(format.strategyShort("fill_first"), "Fill-First");
  assert.equal(format.strategyShort("reset_drain"), "Reset-Drain");
  assert.equal(format.strategyShort("highest_remaining"), "잔여량 최대");
  i18n.setLocale("en", { persist: false });
  assert.equal(format.strategyShort("auto"), "Auto");
  assert.equal(format.strategyShort("fill_first"), "Fill-First");
  assert.equal(format.strategyShort("reset_drain"), "Reset-Drain");
  assert.equal(format.strategyShort("highest_remaining"), "Highest");
  assert.equal(format.isStrategyMono("auto"), false);
  assert.equal(format.isStrategyMono("fill_first"), true);
  assert.equal(format.isStrategyMono("reset_drain"), true);
  assert.equal(format.isStrategyMono("highest_remaining"), false);
  const settings = webSource("render-settings.js");
  assert.match(settings, /strategy\.autoTitle/u);
  assert.match(settings, /settings-advanced/u);
  assert.match(settings, /settings\.advancedTitle/u);
  assert.match(settings, /reset_drain/u);
  assert.match(settings, /strategy\.resetDrainSub/u);
  assert.match(settings, /strategy\.highestTitle/u);
  assert.match(settings, /settings\.toggleResetLabel/u);
  assert.match(settings, /settings\.toggleStickyLabel/u);
  assert.match(settings, /settings\.fieldStickyTtlLabel/u);
  assert.match(settings, /settings\.toggleWarmLabel/u);
  assert.match(settings, /settings\.fieldIdleLabel/u);
  assert.match(settings, /settings\.fieldIdleHelper/u);
});

test("KPI #1 derives live counts from accounts instead of stale overview.accounts in EN and KO", async () => {
  const i18n = (await import(i18nUrl)) as I18nModule;
  const module = (await import(viewModelsUrl)) as ViewModelsModule;
  const staleOverview = {
    accounts: { total: 1, paused: 0, needsLogin: 1, tosError: 0, disabled: 0 },
  };
  const liveAccounts = [{ id: "a", status: "ok" }];
  i18n.setLocale("ko", { persist: false });
  assert.deepEqual(module.computeAccountsKpi(staleOverview, liveAccounts, true), {
    value: "1 / 1",
    foot: "일시정지 0 · 사용 불가 0",
  });
  assert.deepEqual(
    module.computeAccountsKpi(
      staleOverview,
      [
        { id: "a", status: "ok" },
        { id: "b", status: "paused" },
        { id: "c", status: "disabled" },
        { id: "d", status: "tos_error" },
      ],
      true,
    ),
    {
      value: "1 / 4",
      foot: "일시정지 1 · 사용 불가 2",
    },
  );
  i18n.setLocale("en", { persist: false });
  assert.deepEqual(module.computeAccountsKpi(staleOverview, liveAccounts, true), {
    value: "1 / 1",
    foot: "Paused 0 · Unavailable 0",
  });
  assert.deepEqual(module.computeAccountsKpi(staleOverview, [], false), {
    value: "0 / 1",
    foot: "Paused 0 · Unavailable 1",
  });
});

test("KPI #4 subtitle appends cache hit rate from overview or logs", async () => {
  const i18n = (await import(i18nUrl)) as I18nModule;
  const module = (await import(viewModelsUrl)) as ViewModelsModule;
  const nowIso = new Date().toISOString();
  const logs = [
    { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "openai", cacheReused: true, cacheReadTokens: 1200 },
    { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "openai", cacheReused: false, cacheReadTokens: 0 },
  ];
  i18n.setLocale("ko", { persist: false });
  assert.equal(module.computeCallsKpi(logs, true, null).foot, "최근 24시간 · 성공률 100% · 캐시 적중 50%");
  assert.equal(
    module.computeCallsKpi(logs, true, {
      requestsToday: { requests: 3, failures: 1, stickyReuseCount: 2, totalCacheReadTokens: 90, cacheHitRatePct: 66.67 },
    }).foot,
    "최근 24시간 · 성공률 100% · 캐시 적중 67%",
  );
  i18n.setLocale("en", { persist: false });
  assert.equal(module.computeCallsKpi(logs, true, null).foot, "Last 24h · Success 100% · Cache hit 50%");
  assert.equal(
    module.computeCallsKpi(
      [{ timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "openai", cacheReused: false, cacheReadTokens: 0 }],
      true,
      null,
    ).foot,
    "Last 24h · Success 100%",
  );
});

test("ACP rate limits without HTTP status or retries stay visible in Issues in EN and KO", async (t) => {
  const harness = await createTestHarness();
  t.after(async () => {
    const { refresher } = harness.gateway.context;
    if (refresher.isRefreshing("acc-alpha")) {
      await refresher.refreshAccount("acc-alpha");
    }
    await harness.close();
  });
  const event = await harness.http("/api/events/acp", {
    method: "POST",
    body: { event: "account_error", sessionId: "limit", accountId: "acc-alpha", bucket: "gemini",
      errorKind: "rate_limit", failoverAttempts: 0 },
  });
  assert.equal(event.status, 202);
  const response = await harness.http("/api/logs?interface=acp");
  const [log] = (response.body as { logs: Record<string, unknown>[] }).logs;
  assert.equal(log.interface, "acp");
  assert.equal(log.status, "rate_limited");
  assert.equal(log.httpStatus, null);
  assert.equal(log.failoverAttempts, 0);

  const i18n = (await import(i18nUrl)) as I18nModule;
  const { buildLogVM, filterLogs } = (await import(viewModelsUrl)) as ViewModelsModule;
  for (const [locale, label] of [["ko", "한도 초과"], ["en", "429 Limit"]]) {
    i18n.setLocale(locale, { persist: false });
    const vm = buildLogVM(log);
    assert.equal(vm.statusKey, "rate_limited");
    assert.equal(vm.statusLabel, label);
    assert.equal(vm.statusPill, "warn");
    assert.deepEqual(filterLogs([vm], "issues"), [vm]);
  }
});

test("Log VM exposes cacheReadTokens with separators and cacheReused pill flag", async () => {
  const module = (await import(viewModelsUrl)) as ViewModelsModule;
  const reused = module.buildLogVM({
    id: 2,
    timestamp: new Date().toISOString(),
    interface: "openai",
    model: "gemini-helium",
    status: "success",
    promptTokens: 1234,
    completionTokens: 12,
    cacheReadTokens: 5678,
    cacheReused: true,
    failoverAttempts: 0,
  });
  assert.equal(reused.tokens.cache, 5678);
  assert.equal(reused.cacheReused, true);
  const fresh = module.buildLogVM({
    id: 1,
    timestamp: new Date().toISOString(),
    interface: "openai",
    status: "success",
    promptTokens: 100,
    completionTokens: 12,
    cacheReadTokens: 0,
    cacheReused: false,
    failoverAttempts: 0,
  });
  assert.equal(fresh.tokens.cache, null);
  assert.equal(fresh.cacheReused, false);
  const logsSource = webSource("render-logs.js");
  assert.match(logsSource, /tag-cache/u);
  assert.match(logsSource, /logs\.cacheTag/u);
  const editSource = webSource("modal-edit.js");
  assert.match(editSource, /edit\.proxyClear/u);
  assert.match(editSource, /patch\.proxyUrl = null/u);
});

test("v0.3/v0.4 formatters, savings KPI, log search filter, theme and drawer contracts", async () => {
  const i18n = (await import(i18nUrl)) as I18nModule;
  const format = (await import(formatUrl)) as FormatModule;
  const vm = (await import(viewModelsUrl)) as ViewModelsModule;
  assert.equal(format.formatCompactNumber(950), "950");
  assert.equal(format.formatCompactNumber(58240), "58.2K");
  assert.equal(format.formatCompactNumber(2_500_000), "2.50M");
  assert.equal(format.formatUsd(0), "$0.00");
  assert.equal(format.formatUsd(0.0042), "$0.0042");
  assert.equal(format.formatUsd(1.42), "$1.42");
  const now = Date.parse("2026-12-27T12:00:00.000Z");

  i18n.setLocale("ko", { persist: false });
  assert.equal(format.formatRelativeTime(now - 20_000, now), "방금 전");
  assert.equal(format.formatRelativeTime(now - 15 * 60_000, now), "15분 전");
  assert.equal(format.formatRelativeTime(now - 3 * 3_600_000, now), "3시간 전");
  assert.equal(vm.computeSavingsKpi({ summary: { totalRequests: 12, totalTokens: 58200, estimatedSavedUsd: 1.42 } }).foot, "58.2K 토큰 · 참고 API 단가");
  assert.deepEqual(vm.computeCallsSummaryKpi([], false, null, { summary: { totalRequests: 30, successRatePct: 100, cacheHitRatePct: 50 } }), {
    value: "30건",
    foot: "성공률 100% · 캐시 재사용 50%",
  });

  i18n.setLocale("en", { persist: false });
  assert.equal(format.formatRelativeTime(now - 20_000, now), "Just now");
  assert.equal(format.formatRelativeTime(now - 15 * 60_000, now), "15m ago");
  assert.equal(format.formatRelativeTime(now - 3 * 3_600_000, now), "3h ago");
  const emptySavings = vm.computeSavingsKpi({ summary: { totalRequests: 0, totalTokens: 0, estimatedSavedUsd: 0 } });
  assert.equal(emptySavings.value, "$0.00");
  assert.equal(emptySavings.empty, true);
  const realSavings = vm.computeSavingsKpi({ summary: { totalRequests: 12, totalTokens: 58200, estimatedSavedUsd: 1.42 } });
  assert.equal(realSavings.value, "$1.42");
  assert.equal(realSavings.foot, "58.2K tokens · ref. API rate");
  assert.equal(realSavings.empty, false);
  assert.deepEqual(vm.computeCallsSummaryKpi([], false, null, { summary: { totalRequests: 30, successRatePct: 100, cacheHitRatePct: 50 } }), {
    value: "30",
    foot: "Success 100% · Cache reuse 50%",
  });

  const sampleLogs = [
    { ifaceKey: "openai", statusKey: "success", failoverCount: 0, modelLabel: "gemini-4-neon", accountAlias: "primary-mac", errorText: null },
    { ifaceKey: "acp", statusKey: "error", failoverCount: 1, modelLabel: "claude-opus-5-5", accountAlias: "secondary-work", errorText: "rate limited" },
  ];
  assert.equal(vm.filterLogs(sampleLogs, "all", "neon").length, 1);
  assert.equal(vm.filterLogs(sampleLogs, "all", "secondary").length, 1);
  assert.equal(vm.filterLogs(sampleLogs, "all", "rate limited").length, 1);
  assert.equal(vm.filterLogs(sampleLogs, "issues", "claude").length, 1);

  const html = webSource("index.html");
  assert.match(html, /<html lang="en">/u);
  assert.match(html, /meta name="color-scheme" content="light dark"/u);
  assert.match(html, /localStorage\.getItem\("color-scheme"\)/u);
  assert.match(html, /localStorage\.getItem\("agy-gateway-lang"\)/u);
  const drawer = webSource("drawer.js");
  assert.match(drawer, /showModal\(\)/u);
  assert.match(drawer, /closedby/u);
  assert.match(drawer, /returnValue = ""/u);
  assert.match(drawer, /restoreFocusSelector/u);
  assert.doesNotMatch(drawer, /role="dialog"|aria-modal/u);
  const logsJs = webSource("render-logs.js");
  assert.match(logsJs, /new Map\(/u);
  assert.doesNotMatch(logsJs, /CLIENT_PRICING\[model\]/u);
  const clientsJs = webSource("render-clients.js");
  assert.match(clientsJs, /clients\.auth401/u);
  assert.match(clientsJs, /clients\.auth403/u);
  assert.match(clientsJs, /clients\.authUnknown/u);
  assert.match(clientsJs, /clients\.acpNoAccountsLabel/u);
  assert.match(clientsJs, /clients\.acpBusyLabel/u);
  const apiJs = webSource("api.js");
  assert.match(apiJs, /const \{ timeoutMs = null/u);
  assert.match(apiJs, /timeoutMs: PROBE_TIMEOUT_MS/u);
});

test("B11 theme module keeps in-memory state and meta synced when localStorage throws", async () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const meta = { content: "light dark", getAttribute() { return this.content; }, setAttribute(_k: string, v: string) { this.content = v; } };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem() { throw new Error("blocked"); },
      setItem() { throw new Error("blocked"); },
      removeItem() { throw new Error("blocked"); },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector: (sel: string) => (sel === 'meta[name="color-scheme"]' ? meta : null) },
  });
  try {
    const themeUrl = new URL("../../web/theme.js", import.meta.url).href;
    const theme = (await import(`${themeUrl}?t=${Date.now()}`)) as {
      initTheme: () => void;
      getThemeMode: () => string;
      setThemeMode: (m: string) => string;
    };
    theme.initTheme();
    assert.equal(theme.getThemeMode(), "system");
    theme.setThemeMode("dark");
    assert.equal(theme.getThemeMode(), "dark");
    assert.equal(meta.content, "dark");
    theme.setThemeMode("light");
    assert.equal(theme.getThemeMode(), "light");
    assert.equal(meta.content, "light");
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
    else delete (globalThis as Record<string, unknown>).document;
  }
});
