import { h, clear, sk, emptyBlock } from "./dom.js";
import { store, actions } from "./state.js";
import { formatCompactNumber, formatLatency, formatNumber, formatUsd } from "./format.js";
import { buildReportChart, buildShareBar } from "./charts.js";
import { t } from "./i18n.js";

const RANGES = [
  { key: "24h", labelKey: "reports.range24h" },
  { key: "7d", labelKey: "reports.range7d" },
  { key: "30d", labelKey: "reports.range30d" },
];

const METRICS = [
  { key: "requests", labelKey: "reports.metricRequests" },
  { key: "tokens", labelKey: "reports.metricTokens" },
];

function buildToolbar() {
  const rangeSwitch = h("div", { class: "segmented", role: "group", "aria-label": t("reports.rangeAria") });
  for (const option of RANGES) {
    rangeSwitch.append(
      h("button", {
        type: "button",
        class: "segmented__btn",
        "aria-pressed": store.analyticsRange === option.key ? "true" : "false",
        text: t(option.labelKey),
        onClick: () => {
          if (store.analyticsRange !== option.key) {
            actions.loadAnalyticsReport(option.key);
          }
        },
      }),
    );
  }
  const metricSwitch = h("div", { class: "segmented", role: "group", "aria-label": t("reports.metricAria") });
  for (const option of METRICS) {
    metricSwitch.append(
      h("button", {
        type: "button",
        class: "segmented__btn",
        "aria-pressed": store.analyticsMetric === option.key ? "true" : "false",
        text: t(option.labelKey),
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
    h("span", { class: "report-caption", text: t("reports.caption") }),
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
  const cacheSub = summary.cacheSavedUsd > 0
    ? t("reports.tileSavingsCacheSub", { usd: formatUsd(summary.cacheSavedUsd) })
    : t("reports.tileSavingsReuseSub", { count: summary.stickyReuseCount });
  const latMain = formatLatency(summary.avgLatencyMs);
  const latSub = t("reports.tileLatencySub", { p50: formatLatency(summary.p50LatencyMs), p95: formatLatency(summary.p95LatencyMs) });
  return h(
    "div",
    { class: "report-stats" },
    statTile(
      t("reports.tileCalls"),
      t("common.callsUnit", { value: formatNumber(summary.totalRequests) }),
      t("reports.tileCallsSub", { rate: successPct, errors: formatNumber(summary.errorRequests), failovers: formatNumber(summary.failoverRequests) }),
    ),
    statTile(
      t("reports.tileTokens"),
      formatCompactNumber(summary.totalTokens),
      t("reports.tileTokensSub", { prompt: formatCompactNumber(summary.promptTokens), completion: formatCompactNumber(summary.completionTokens), cache: formatCompactNumber(summary.cacheReadTokens) }),
    ),
    statTile(t("reports.tileSavings"), formatUsd(summary.estimatedSavedUsd), cacheSub),
    statTile(t("reports.tileLatency"), latMain, latSub),
  );
}

function buildModelBreakdown(byModel) {
  const card = h("section", { class: "breakdown-card" }, h("h3", { class: "breakdown-card__title", text: t("reports.modelBreakdown") }), buildShareBar(byModel));
  const table = h(
    "table",
    { class: "mini-table" },
    h(
      "thead",
      {},
      h("tr", {}, ["reports.colModel", "reports.colCalls", "reports.colTokens", "reports.colShare", "reports.colEst"].map((k) => h("th", { scope: "col", text: t(k) }))),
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
  const card = h("section", { class: "breakdown-card" }, h("h3", { class: "breakdown-card__title", text: t("reports.accountBreakdown") }));
  const table = h(
    "table",
    { class: "mini-table" },
    h(
      "thead",
      {},
      h("tr", {}, ["reports.colAccount", "reports.colCalls", "reports.colSuccess", "reports.colCache", "reports.colAvgLat", "reports.colTokens", "reports.colEst"].map((k) => h("th", { scope: "col", text: t(k) }))),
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
        emptyBlock({ title: t("reports.loadErrorTitle"), body: t("reports.loadErrorBody"), actionLabel: t("common.retry"), onAction: () => actions.loadAnalyticsReport(store.analyticsRange), iconName: "alert" }),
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
      ? h("section", { class: "chart-card" }, h("h3", { class: "chart-card__title", text: t("reports.emptyChartTitle") }), buildReportChart(report.timeseries, store.analyticsMetric))
      : null;
    const empty = h(
      "div",
      { class: "log-panel log-panel--state" },
      emptyBlock({ title: t("reports.emptyTitle"), body: t("reports.emptyBody"), actionLabel: t("common.viewClients"), onAction: () => actions.setTab("clients") }),
    );
    clear(slot, toolbar, empty, chartCard);
    return;
  }
  const chartCard = h(
    "section",
    { class: "chart-card" },
    h("div", { class: "chart-card__head" }, h("h3", { class: "chart-card__title", text: store.analyticsMetric === "tokens" ? t("reports.trendTokens") : t("reports.trendCalls") }), h("span", { class: "chart-card__meta mono", text: store.analyticsRange.toUpperCase() })),
    buildReportChart(report.timeseries, store.analyticsMetric),
  );
  const breakdowns = h("div", { class: "breakdown-grid" }, buildModelBreakdown(report.byModel), buildAccountBreakdown(report.byAccount));
  clear(slot, toolbar, buildSummaryTiles(report.summary), chartCard, breakdowns);
}
