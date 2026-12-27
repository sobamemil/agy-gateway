import { h, clear, sk, pill, buildBanner, emptyBlock, makeButton } from "./dom.js";
import { icon } from "./icons.js";
import { store, actions } from "./state.js";
import { formatFullTitle, formatLatency, formatNumber, formatUsd } from "./format.js";
import { buildLogVM, filterLogs, sortLogsNewestFirst } from "./view-models.js";
import { drawerKv, drawerSection, openDrawer } from "./drawer.js";
import { t } from "./i18n.js";

const FILTERS = [
  { key: "all", labelKey: "logs.filterAll" },
  { key: "openai", labelKey: "logs.filterOpenai" },
  { key: "acp", labelKey: "logs.filterAcp" },
  { key: "issues", labelKey: "logs.filterIssues" },
];

const COLUMNS = [
  { labelKey: "logs.colTime", width: "92px" },
  { labelKey: "logs.colIface", width: "108px" },
  { labelKey: "logs.colModel", width: null },
  { labelKey: "logs.colAccount", width: null },
  { labelKey: "logs.colFailover", width: "92px" },
  { labelKey: "logs.colStatus", width: "102px" },
  { labelKey: "logs.colTokens", width: "220px" },
  { labelKey: "logs.colLatency", width: "80px" },
];

const CLIENT_PRICING = new Map([
  ["gemini-4-neon", { input: 2.0, output: 12.0, cache: 0.2 }],
  ["gemini-4-carbon", { input: 3.0, output: 15.0, cache: 0.3 }],
  ["gemini-4-hydrogen", { input: 0.75, output: 3.5, cache: 0.08 }],
  ["gemini-helium", { input: 1.25, output: 10.0, cache: 0.13 }],
  ["claude-opus-5-5", { input: 15.0, output: 75.0, cache: 1.5 }],
  ["claude-sonnet-5-5", { input: 3.0, output: 15.0, cache: 0.3 }],
]);

function estimateRowUsd(raw) {
  const model = typeof raw?.model === "string" ? raw.model.replace(/-(none|low|medium|high|xhigh|max)$/u, "") : "";
  const fallback = raw?.bucket === "3p" || model.includes("claude") ? { input: 3.0, output: 15.0, cache: 0.3 } : { input: 1.25, output: 10.0, cache: 0.13 };
  const p = CLIENT_PRICING.get(model) ?? fallback;
  const prompt = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number.isFinite(Number(raw?.promptTokens)) ? Number(raw.promptTokens) : 0));
  const completion = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number.isFinite(Number(raw?.completionTokens)) ? Number(raw.completionTokens) : 0));
  const cache = Math.min(Math.max(0, Number.isFinite(Number(raw?.cacheReadTokens)) ? Number(raw.cacheReadTokens) : 0), prompt);
  const uncached = Math.max(0, prompt - cache);
  return (uncached / 1_000_000) * p.input + (cache / 1_000_000) * p.cache + (completion / 1_000_000) * p.output;
}

function openLogInspector(vm, trigger) {
  const raw = vm.raw ?? {};
  const metaGrid = h(
    "dl",
    { class: "drawer-grid" },
    drawerKv(t("logs.kvTime"), vm.fullTimeTitle || vm.timeLabel, { mono: true }),
    drawerKv(t("logs.kvId"), raw.requestId || `log-${vm.id}`, { mono: true }),
    drawerKv(t("logs.colIface"), vm.ifaceLabel),
    drawerKv(t("logs.colModel"), vm.modelLabel ?? "–", { mono: true }),
    drawerKv(t("logs.kvBucket"), raw.bucket ?? "–", { mono: true }),
    drawerKv(t("logs.colAccount"), vm.accountAlias ?? "–"),
    drawerKv(t("logs.kvHttp"), raw.httpStatus !== null && raw.httpStatus !== undefined ? String(raw.httpStatus) : "–", { mono: true }),
    drawerKv(t("logs.colStatus"), vm.statusLabel, { tone: vm.statusPill === "ok" ? "ok" : vm.statusPill === "danger" ? "danger" : null }),
    drawerKv(t("logs.kvLatency"), formatLatency(vm.latencyMs), { mono: true }),
    drawerKv(t("logs.kvFailovers"), t("logs.kvFailoversVal", { n: vm.failoverCount }), { mono: true }),
  );
  const tokenGrid = h(
    "dl",
    { class: "drawer-grid" },
    drawerKv(t("logs.kvInTokens"), vm.tokens.input !== null ? formatNumber(vm.tokens.input) : "–", { mono: true }),
    drawerKv(t("logs.kvOutTokens"), vm.tokens.output !== null ? formatNumber(vm.tokens.output) : "–", { mono: true }),
    drawerKv(t("logs.kvCacheRead"), vm.tokens.cache !== null ? formatNumber(vm.tokens.cache) : "0", { mono: true }),
    drawerKv(t("logs.kvCacheReuse"), vm.cacheReused ? t("logs.kvReused") : t("logs.kvFresh")),
    drawerKv(t("logs.kvRefUsd"), formatUsd(estimateRowUsd(raw)), { mono: true }),
  );
  const bodyNodes = [drawerSection(t("logs.secMeta"), metaGrid), drawerSection(t("logs.secTokens"), tokenGrid)];
  if (Array.isArray(raw.attemptErrors) && raw.attemptErrors.length > 0) {
    const attemptList = h(
      "ul",
      { class: "drawer-attempts" },
      raw.attemptErrors.map((err) =>
        h(
          "li",
          { class: "drawer-attempt" },
          h("div", { class: "drawer-attempt__head" }, h("span", { class: "drawer-attempt__alias", text: err.accountAlias || err.accountId || "unknown" }), h("span", { class: "tag-failover mono", text: err.kind || "error" })),
          h("pre", { class: "drawer-code", text: err.message || "" }),
        ),
      ),
    );
    bodyNodes.push(drawerSection(t("logs.secAttempts"), attemptList));
  }
  if (vm.errorText) {
    bodyNodes.push(drawerSection(t("logs.secError"), h("pre", { class: "drawer-code", text: vm.errorText })));
  }
  const safeId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(String(vm.id))
    : String(vm.id).replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
  openDrawer({
    eyebrow: t("logs.drawerEyebrow", { id: vm.id }),
    title: vm.modelLabel ?? vm.ifaceLabel,
    subtitle: `${formatFullTitle(vm.timestamp) || vm.timeLabel} · ${vm.accountAlias ?? t("logs.noAccount")}`,
    bodyNodes,
    trigger,
    restoreFocusSelector: `tr.log-row[data-log-id="${safeId}"]`,
  });
}

function tokenNodes(vm) {
  if (vm.tokensEmpty) {
    return [h("span", { class: "muted-dash", text: "–" })];
  }
  const fmt = (value) => (value === null ? "–" : formatNumber(value));
  const nodes = [];
  const parts = [fmt(vm.tokens.input), fmt(vm.tokens.output), fmt(vm.tokens.cache)];
  parts.forEach((part, index) => {
    if (index > 0) nodes.push(h("span", { class: "token-dot", text: " · " }));
    nodes.push(h("span", { text: part }));
  });
  return nodes;
}

function failoverBadge(count) {
  return h("span", { class: "tag-failover", text: count === 1 ? t("logs.failover") : t("logs.failoverCount", { n: count }) });
}

function buildTimeCell(vm) {
  return h(
    "td",
    { class: "cell-time", title: vm.fullTimeTitle, dataset: { label: t("logs.colTime") } },
    h("span", { class: "time-main", text: vm.timeLabel }),
    vm.dateLabel ? h("span", { class: "time-sub", text: vm.dateLabel }) : null,
  );
}

function buildModelCell(vm) {
  if (!vm.modelLabel) {
    return h("td", { class: "cell-model", dataset: { label: t("logs.colModel") } }, h("span", { class: "model-text muted-dash", text: "–" }));
  }
  return h("td", { class: "cell-model", title: vm.modelLabel, dataset: { label: t("logs.colModel") } }, h("span", { class: "model-text", text: vm.modelLabel }));
}

function buildAccountCell(vm) {
  return h(
    "td",
    { class: "cell-account", dataset: { label: t("logs.colAccount") } },
    vm.accountAlias ? h("span", { class: "acct-text", title: vm.accountAlias, text: vm.accountAlias }) : h("span", { class: "muted-dash", text: "–" }),
  );
}

function buildFailoverCell(vm) {
  return h("td", { class: "cell-failover", dataset: { label: t("logs.colFailover") } }, vm.failoverCount > 0 ? failoverBadge(vm.failoverCount) : h("span", { class: "muted-dash", text: "–" }));
}

function cachePill(vm) {
  return vm.cacheReused ? h("span", { class: "tag-cache", "aria-label": t("logs.cacheAria"), text: t("logs.cacheTag") }) : null;
}

function buildTokensCell(vm) {
  return h("td", { class: "cell-tokens", dataset: { label: t("logs.colTokensShort") } }, h("span", { class: "tokens-wrap" }, tokenNodes(vm), cachePill(vm)));
}

function buildLatencyCell(vm) {
  const warn = vm.latencyMs !== null && vm.latencyMs > 5000;
  return h("td", { class: `cell-latency${warn ? " is-warn" : ""}`, dataset: { label: t("logs.colLatency") }, text: formatLatency(vm.latencyMs) });
}

function buildRow(vm) {
  const row = h(
    "tr",
    {
      class: "log-row is-clickable",
      tabIndex: 0,
      "aria-label": t("logs.rowAria", { time: vm.timeLabel, target: vm.modelLabel ?? vm.ifaceLabel, status: vm.statusLabel }),
      dataset: { logId: vm.id },
      onClick: (event) => openLogInspector(vm, event.currentTarget),
      onKeydown: (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openLogInspector(vm, event.currentTarget);
        }
      },
    },
    buildTimeCell(vm),
    h("td", { class: "cell-iface", dataset: { label: t("logs.colIface") } }, h("span", { class: `tag-iface tag-iface--${vm.ifaceKey}`, text: vm.ifaceLabel })),
    buildModelCell(vm),
    buildAccountCell(vm),
    buildFailoverCell(vm),
    h("td", { class: "cell-status", dataset: { label: t("logs.colStatus") } }, pill(vm.statusPill, vm.statusLabel)),
    buildTokensCell(vm),
    buildLatencyCell(vm),
  );
  return row;
}

function buildTable(vms) {
  const colgroup = h("colgroup", {}, COLUMNS.map((column) => (column.width ? h("col", { style: { width: column.width } }) : h("col"))));
  const head = h("thead", {}, h("tr", {}, COLUMNS.map((column) => h("th", { scope: "col", text: t(column.labelKey) }))));
  const body = h("tbody", {}, vms.map((vm) => buildRow(vm)));
  return h(
    "div",
    { class: "table-wrapper", role: "region", tabIndex: 0, "aria-label": t("logs.regionAria") },
    h("table", { class: "log-table" }, colgroup, head, body),
  );
}

function buildSkeleton() {
  const rows = [0, 1, 2, 3, 4, 5].map(() => h("div", { class: "log-skeleton__row", "aria-hidden": "true" }, sk(72, 12), sk(54, 20), sk(140, 12), sk(220, 12)));
  return h("div", { class: "log-panel log-panel--state" }, rows);
}

function updateLogRowsOnly() {
  const host = document.getElementById("logs-body-slot");
  const metaSlot = document.getElementById("logs-meta-slot");
  if (!host || !metaSlot) {
    renderLogs();
    return;
  }
  const allVms = sortLogsNewestFirst(store.logs.map((log) => buildLogVM(log)));
  const filtered = filterLogs(allVms, store.logFilter, store.logQuery);
  metaSlot.textContent = metaText(allVms, filtered);
  clear(host, buildPanel(allVms, filtered));
}

function metaText(allVms, filtered) {
  if (!store.logsLoaded && !store.logsError) return t("logs.metaLoading");
  if (store.logsError && !store.logsLoaded) return t("logs.metaError");
  if (store.logFilter === "all" && !store.logQuery.trim()) return t("logs.metaLive", { n: filtered.length });
  return t("logs.metaFiltered", { shown: filtered.length, total: allVms.length });
}

function buildToolbar(vms, filtered) {
  const disabled = !store.logsLoaded || store.logsError;
  const segmented = h("div", { class: "segmented", role: "group", "aria-label": t("logs.filterAria") });
  for (const filter of FILTERS) {
    segmented.append(
      h("button", {
        type: "button",
        class: "segmented__btn",
        "aria-pressed": store.logFilter === filter.key ? "true" : "false",
        text: t(filter.labelKey),
        disabled,
        onClick: () => {
          store.logFilter = filter.key;
          actions.renderLogs();
        },
      }),
    );
  }
  const searchInput = h("input", {
    type: "search",
    class: "log-search__input",
    id: "log-search-input",
    placeholder: t("logs.searchPlaceholder"),
    "aria-label": t("logs.searchAria"),
    value: store.logQuery ?? "",
    disabled,
    onInput: (event) => {
      store.logQuery = event.currentTarget.value;
      updateLogRowsOnly();
    },
  });
  const searchWrap = h("div", { class: "log-search" }, icon("search", 14), searchInput);
  const meta = h("span", { class: "log-meta", id: "logs-meta-slot", text: metaText(vms, filtered) });
  return h("div", { class: "log-toolbar" }, segmented, searchWrap, meta);
}

function filterEmptyBlock() {
  const isIssues = store.logFilter === "issues";
  const wrap = h(
    "div",
    { class: "empty-block" },
    h("p", { class: "empty-block__title", text: t("logs.emptyFilteredTitle") }),
    h("p", { class: "empty-block__body", text: isIssues ? t("logs.emptyFilteredIssues") : t("logs.emptyFilteredBody") }),
  );
  wrap.append(
    makeButton({
      variant: "ghost",
      label: t("common.viewAll"),
      className: "empty-block__action",
      onClick: () => {
        store.logFilter = "all";
        store.logQuery = "";
        actions.renderLogs();
      },
    }),
  );
  return wrap;
}

function buildPanel(vms, filtered) {
  if (!store.logsLoaded && !store.logsError) {
    return buildSkeleton();
  }
  if (store.logsError && !store.logsLoaded) {
    return h(
      "div",
      { class: "log-panel log-panel--state" },
      emptyBlock({ title: t("logs.loadErrorTitle"), body: t("logs.loadErrorBody"), actionLabel: t("common.retry"), onAction: () => actions.reloadLogs(true), iconName: "alert" }),
    );
  }
  if (vms.length === 0) {
    return h(
      "div",
      { class: "log-panel log-panel--state" },
      emptyBlock({ title: t("logs.emptyTitle"), body: t("logs.emptyBody"), actionLabel: t("common.viewClients"), onAction: () => actions.setTab("clients") }),
    );
  }
  if (filtered.length === 0) {
    return h("div", { class: "log-panel log-panel--state" }, filterEmptyBlock());
  }
  return h("div", { class: "log-panel" }, buildTable(filtered));
}

export function renderLogs() {
  const slot = document.getElementById("logs-slot");
  if (!slot) return;
  const activeSearch = document.activeElement?.id === "log-search-input";
  if (activeSearch) {
    updateLogRowsOnly();
    return;
  }
  const allVms = sortLogsNewestFirst(store.logs.map((log) => buildLogVM(log)));
  const vms = filterLogs(allVms, store.logFilter, store.logQuery);
  const toolbar = buildToolbar(allVms, vms);
  const banners = h("div", { class: "log-banners" });
  if (store.logsPollError && store.logsLoaded && store.logs.length > 0) {
    banners.append(buildBanner({ kind: "warning", text: t("logs.pollWarning"), actionLabel: t("common.retry"), onAction: () => actions.reloadLogs(true) }));
  }
  const bodySlot = h("div", { id: "logs-body-slot" }, buildPanel(allVms, vms));
  clear(slot, toolbar, banners, bodySlot);
}
