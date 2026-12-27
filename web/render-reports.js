import { h, clear, sk, emptyBlock } from "./dom.js";
import { store, actions } from "./state.js";
import { formatCompactNumber, formatLatency, formatNumber, formatUsd } from "./format.js";
import { buildReportChart, buildShareBar } from "./charts.js";

const RANGES = [
  { key: "24h", label: "24시간" },
  { key: "7d", label: "7일" },
  { key: "30d", label: "30일" },
];

const METRICS = [
  { key: "requests", label: "호출 수" },
  { key: "tokens", label: "토큰" },
];

function buildToolbar() {
  const rangeSwitch = h("div", { class: "segmented", role: "group", "aria-label": "리포트 기간" });
  for (const option of RANGES) {
    rangeSwitch.append(
      h("button", {
        type: "button",
        class: "segmented__btn",
        "aria-pressed": store.analyticsRange === option.key ? "true" : "false",
        text: option.label,
        onClick: () => {
          if (store.analyticsRange !== option.key) {
            actions.loadAnalyticsReport(option.key);
          }
        },
      }),
    );
  }
  const metricSwitch = h("div", { class: "segmented", role: "group", "aria-label": "차트 지표" });
  for (const option of METRICS) {
    metricSwitch.append(
      h("button", {
        type: "button",
        class: "segmented__btn",
        "aria-pressed": store.analyticsMetric === option.key ? "true" : "false",
        text: option.label,
        onClick: () => {
          if (store.analyticsMetric !== option.key) {
            store.analyticsMetric = option.key;
            actions.renderReports();
          }
        },
      }),
    );
  }
  return h(
    "div",
    { class: "report-toolbar" },
    h("div", { class: "report-toolbar__controls" }, rangeSwitch, metricSwitch),
    h("span", { class: "report-caption", text: "공개 API 단가 기반 추정치이며 실제 과금이 아닙니다" }),
  );
}

function statTile(label, value, sub) {
  return h(
    "article",
    { class: "stat-tile" },
    h("div", { class: "stat-tile__label", text: label }),
    h("div", { class: "stat-tile__value mono", text: value }),
    h("div", { class: "stat-tile__sub", text: sub }),
  );
}

function buildSummaryTiles(summary) {
  const successPct = summary.totalRequests > 0 ? `${Math.round(summary.successRatePct)}%` : "–";
  const cacheSub = summary.cacheSavedUsd > 0 ? `캐시 절약 ${formatUsd(summary.cacheSavedUsd)} 포함` : `캐시 재사용 ${summary.stickyReuseCount}건`;
  const latMain = formatLatency(summary.avgLatencyMs);
  const latSub = `P50 ${formatLatency(summary.p50LatencyMs)} · P95 ${formatLatency(summary.p95LatencyMs)}`;
  return h(
    "div",
    { class: "report-stats" },
    statTile("총 호출 · 성공률", `${formatNumber(summary.totalRequests)}건`, `성공률 ${successPct} · 오류 ${formatNumber(summary.errorRequests)}건 · 페일오버 ${formatNumber(summary.failoverRequests)}건`),
    statTile("총 토큰", formatCompactNumber(summary.totalTokens), `입력 ${formatCompactNumber(summary.promptTokens)} · 출력 ${formatCompactNumber(summary.completionTokens)} · 캐시 ${formatCompactNumber(summary.cacheReadTokens)}`),
    statTile("API 환산 절약액", formatUsd(summary.estimatedSavedUsd), cacheSub),
    statTile("응답 속도", latMain, latSub),
  );
}

function buildModelBreakdown(byModel) {
  const card = h("section", { class: "breakdown-card" }, h("h3", { class: "breakdown-card__title", text: "모델별 사용 비중" }), buildShareBar(byModel));
  const table = h(
    "table",
    { class: "mini-table" },
    h(
      "thead",
      {},
      h("tr", {}, ["모델", "호출", "토큰", "비중", "추정액"].map((label) => h("th", { scope: "col", text: label }))),
    ),
    h(
      "tbody",
      {},
      byModel.map((row, idx) =>
        h(
          "tr",
          {},
          h(
            "td",
            {},
            h("span", { class: "model-cell" }, h("span", { class: `swatch swatch--${Math.min(idx, 3)}`, "aria-hidden": "true" }), h("span", { class: "mono", text: row.model })),
          ),
          h("td", { class: "mono num", text: formatNumber(row.requests) }),
          h("td", { class: "mono num", text: formatCompactNumber(row.totalTokens) }),
          h("td", { class: "mono num", text: `${row.sharePct.toFixed(1)}%` }),
          h("td", { class: "mono num", text: formatUsd(row.estimatedSavedUsd) }),
        ),
      ),
    ),
  );
  card.append(h("div", { class: "mini-table-wrap" }, table));
  return card;
}

function buildAccountBreakdown(byAccount) {
  const card = h("section", { class: "breakdown-card" }, h("h3", { class: "breakdown-card__title", text: "계정별 실적" }));
  const table = h(
    "table",
    { class: "mini-table" },
    h(
      "thead",
      {},
      h("tr", {}, ["계정", "호출", "성공률", "캐시", "평균 지연", "토큰", "추정액"].map((label) => h("th", { scope: "col", text: label }))),
    ),
    h(
      "tbody",
      {},
      byAccount.map((row) =>
        h(
          "tr",
          {},
          h("td", { class: "acct-name", text: row.alias }),
          h("td", { class: "mono num", text: formatNumber(row.requests) }),
          h("td", { class: "mono num", text: row.requests > 0 ? `${Math.round(row.successRatePct)}%` : "–" }),
          h("td", { class: "mono num", text: row.requests > 0 ? `${Math.round(row.cacheHitRatePct)}%` : "–" }),
          h("td", { class: "mono num", text: formatLatency(row.avgLatencyMs) }),
          h("td", { class: "mono num", text: formatCompactNumber(row.totalTokens) }),
          h("td", { class: "mono num", text: formatUsd(row.estimatedSavedUsd) }),
        ),
      ),
    ),
  );
  card.append(h("div", { class: "mini-table-wrap" }, table));
  return card;
}

function buildSkeleton() {
  return h(
    "div",
    { class: "report-skeleton", "aria-busy": "true" },
    h("div", { class: "report-stats" }, [0, 1, 2, 3].map(() => h("div", { class: "stat-tile" }, sk(80, 12), sk(100, 24), sk(140, 11)))),
    h("div", { class: "chart-card" }, sk("100%", 240, 8)),
  );
}

export function renderReports() {
  const slot = document.getElementById("reports-slot");
  if (!slot) return;
  const toolbar = buildToolbar();
  const report = store.analyticsReport && store.analyticsReport.range === store.analyticsRange ? store.analyticsReport : null;
  if (store.analyticsLoading && !report) {
    clear(slot, toolbar, buildSkeleton());
    return;
  }
  if (store.analyticsError && !report) {
    clear(
      slot,
      toolbar,
      h(
        "div",
        { class: "log-panel log-panel--state" },
        emptyBlock({ title: "리포트 데이터를 불러오지 못했습니다", body: "게이트웨이 연결 상태를 확인한 뒤 다시 시도하세요.", actionLabel: "다시 시도", onAction: () => actions.loadAnalyticsReport(store.analyticsRange), iconName: "alert" }),
      ),
    );
    return;
  }
  if (!report) {
    clear(slot, toolbar, buildSkeleton());
    return;
  }
  if (report.summary.totalRequests === 0) {
    const chartCard = report
      ? h("section", { class: "chart-card" }, h("h3", { class: "chart-card__title", text: "시간별 추이" }), buildReportChart(report.timeseries, store.analyticsMetric))
      : null;
    const empty = h(
      "div",
      { class: "log-panel log-panel--state" },
      emptyBlock({ title: "선택한 기간에 호출 기록이 없습니다", body: "OpenAI 호환 /v1 또는 ACP 요청이 발생하면 사용량과 추정 절약액이 집계됩니다.", actionLabel: "API · 연동 보기", onAction: () => actions.setTab("clients") }),
    );
    clear(slot, toolbar, empty, chartCard);
    return;
  }
  const chartCard = h(
    "section",
    { class: "chart-card" },
    h("div", { class: "chart-card__head" }, h("h3", { class: "chart-card__title", text: store.analyticsMetric === "tokens" ? "토큰 사용량 추이" : "호출 수 추이" }), h("span", { class: "chart-card__meta mono", text: store.analyticsRange.toUpperCase() })),
    buildReportChart(report.timeseries, store.analyticsMetric),
  );
  const breakdowns = h("div", { class: "breakdown-grid" }, buildModelBreakdown(report.byModel), buildAccountBreakdown(report.byAccount));
  clear(slot, toolbar, buildSummaryTiles(report.summary), chartCard, breakdowns);
}
