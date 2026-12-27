import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

interface CallsKpi {
  readonly value: string;
  readonly foot: string;
}

interface LogVm {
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
  readonly computeCacheHitPct: (logs: readonly unknown[], logsLoaded: boolean, overview: unknown) => number | null;
  readonly buildLogVM: (log: unknown) => LogVm;
}

interface FormatModule {
  readonly strategyShort: (strategy: string) => string;
  readonly isStrategyMono: (strategy: string) => boolean;
}

const viewModelsUrl = new URL("../../web/view-models.js", import.meta.url).href;
const formatUrl = new URL("../../web/format.js", import.meta.url).href;

function webSource(name: string): string {
  return readFileSync(new URL(`../../web/${name}`, import.meta.url), "utf8");
}

test("KPI #4 counts only real calls, excludes legacy ACP lifecycle rows, and reports 100% success", async () => {
  const module = (await import(viewModelsUrl)) as ViewModelsModule;
  const nowIso = new Date().toISOString();
  const logs = [
    { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "openai" },
    { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "acp" },
    { timestamp: nowIso, status: "acp_started", failoverAttempts: 0, interface: "acp" },
    { timestamp: nowIso, status: "acp_ended", failoverAttempts: 0, interface: "acp" },
    { timestamp: nowIso, status: "acp_exit", failoverAttempts: 0, interface: "acp" },
  ];
  const kpi = module.computeCallsKpi(logs, true, null);
  assert.equal(kpi.value, "2 / 0");
  assert.match(kpi.foot, /성공률 100%/u);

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
  assert.match(withError.foot, /성공률 50%/u);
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
  const styles = webSource("styles.css");
  assert.match(styles, /\.callout__rest \{ color: var\(--text-2\); \}/u);
  assert.match(styles, /\.pool-meta \{ height: auto; flex-direction: column; align-items: flex-start;/u);
});

test("Strategy labels cover auto, fill_first, reset_drain, and highest_remaining", async () => {
  const format = (await import(formatUrl)) as FormatModule;
  assert.equal(format.strategyShort("auto"), "자동");
  assert.equal(format.strategyShort("fill_first"), "Fill-First");
  assert.equal(format.strategyShort("reset_drain"), "Reset-Drain");
  assert.equal(format.strategyShort("highest_remaining"), "잔여량 최대");
  assert.equal(format.isStrategyMono("auto"), false);
  assert.equal(format.isStrategyMono("fill_first"), true);
  assert.equal(format.isStrategyMono("reset_drain"), true);
  assert.equal(format.isStrategyMono("highest_remaining"), false);
  const settings = webSource("render-settings.js");
  assert.match(settings, /자동 최적화/u);
  assert.match(settings, /settings-advanced/u);
  assert.match(settings, /고급 설정/u);
  assert.match(settings, /reset_drain/u);
  assert.match(settings, /초기화 임박 우선/u);
  assert.match(settings, /Highest-Remaining/u);
  assert.match(settings, /초기화 임박 계정 우선/u);
  assert.match(settings, /멀티턴 세션 캐시 재사용/u);
  assert.match(settings, /캐시 유지 시간/u);
  assert.match(settings, /격리 계정 워밍업 서버/u);
  assert.match(settings, /스트림 무응답 타임아웃/u);
  assert.match(settings, /Mac 슬립 클록 점프 자동 보정/u);
});

test("KPI #1 derives live counts from accounts instead of stale overview.accounts", async () => {
  const module = (await import(viewModelsUrl)) as ViewModelsModule;
  const staleOverview = {
    accounts: { total: 1, paused: 0, needsLogin: 1, tosError: 0, disabled: 0 },
  };
  const liveAccounts = [{ id: "a", status: "ok" }];
  assert.deepEqual(module.computeAccountsKpi(staleOverview, liveAccounts, true), {
    value: "1 / 1",
    foot: "일시정지 0 · 사용 불가 0",
  });
  assert.deepEqual(module.computeAccountsKpi(staleOverview, liveAccounts), {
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
  assert.deepEqual(module.computeAccountsKpi(staleOverview, [], false), {
    value: "0 / 1",
    foot: "일시정지 0 · 사용 불가 1",
  });
});

test("KPI #4 subtitle appends cache hit rate from overview or logs", async () => {
  const module = (await import(viewModelsUrl)) as ViewModelsModule;
  const nowIso = new Date().toISOString();
  const logs = [
    { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "openai", cacheReused: true, cacheReadTokens: 1200 },
    { timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "openai", cacheReused: false, cacheReadTokens: 0 },
  ];
  const fromLogs = module.computeCallsKpi(logs, true, null);
  assert.equal(fromLogs.foot, "최근 24시간 · 성공률 100% · 캐시 적중 50%");
  const fromOverview = module.computeCallsKpi(logs, true, {
    requestsToday: { requests: 3, failures: 1, stickyReuseCount: 2, totalCacheReadTokens: 90, cacheHitRatePct: 66.67 },
  });
  assert.equal(fromOverview.foot, "최근 24시간 · 성공률 100% · 캐시 적중 67%");
  const noCache = module.computeCallsKpi(
    [{ timestamp: nowIso, status: "success", failoverAttempts: 0, interface: "openai", cacheReused: false, cacheReadTokens: 0 }],
    true,
    null,
  );
  assert.equal(noCache.foot, "최근 24시간 · 성공률 100%");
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
  assert.match(logsSource, /text: "캐시"/u);
  const editSource = webSource("modal-edit.js");
  assert.match(editSource, /프록시 해제\(직접 연결로 전환\)/u);
  assert.match(editSource, /patch\.proxyUrl = null/u);
});
