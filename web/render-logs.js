import { h, clear, sk, pill, buildBanner, emptyBlock, makeButton } from "./dom.js";
import { icon } from "./icons.js";
import { store, actions } from "./state.js";
import { formatFullTitle, formatLatency, formatNumber, formatUsd } from "./format.js";
import { buildLogVM, filterLogs, sortLogsNewestFirst } from "./view-models.js";
import { drawerKv, drawerSection, openDrawer } from "./drawer.js";

const FILTERS = [
  { key: "all", label: "전체" },
  { key: "openai", label: "OpenAI /v1" },
  { key: "acp", label: "ACP" },
  { key: "issues", label: "오류·페일오버" },
];

const COLUMNS = [
  { label: "시간", width: "92px" },
  { label: "인터페이스", width: "108px" },
  { label: "모델", width: null },
  { label: "라우팅 계정", width: null },
  { label: "페일오버", width: "92px" },
  { label: "상태", width: "102px" },
  { label: "토큰 (입력·출력·캐시)", width: "220px" },
  { label: "지연", width: "80px" },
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
    drawerKv("시각", vm.fullTimeTitle || vm.timeLabel, { mono: true }),
    drawerKv("요청 ID", raw.requestId || `log-${vm.id}`, { mono: true }),
    drawerKv("인터페이스", vm.ifaceLabel),
    drawerKv("모델", vm.modelLabel ?? "–", { mono: true }),
    drawerKv("버킷", raw.bucket ?? "–", { mono: true }),
    drawerKv("라우팅 계정", vm.accountAlias ?? "–"),
    drawerKv("HTTP 상태", raw.httpStatus !== null && raw.httpStatus !== undefined ? String(raw.httpStatus) : "–", { mono: true }),
    drawerKv("상태", vm.statusLabel, { tone: vm.statusPill === "ok" ? "ok" : vm.statusPill === "danger" ? "danger" : null }),
    drawerKv("응답 지연", formatLatency(vm.latencyMs), { mono: true }),
    drawerKv("페일오버 횟수", `${vm.failoverCount}회`, { mono: true }),
  );
  const tokenGrid = h(
    "dl",
    { class: "drawer-grid" },
    drawerKv("입력 토큰", vm.tokens.input !== null ? formatNumber(vm.tokens.input) : "–", { mono: true }),
    drawerKv("출력 토큰", vm.tokens.output !== null ? formatNumber(vm.tokens.output) : "–", { mono: true }),
    drawerKv("캐시 읽기", vm.tokens.cache !== null ? formatNumber(vm.tokens.cache) : "0", { mono: true }),
    drawerKv("세션 캐시 재사용", vm.cacheReused ? "재사용" : "신규"),
    drawerKv("참고 API 환산액", formatUsd(estimateRowUsd(raw)), { mono: true }),
  );
  const bodyNodes = [drawerSection("요청 정보", metaGrid), drawerSection("토큰 · 추정 가치", tokenGrid)];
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
    bodyNodes.push(drawerSection("시도 오류 이력 (마스킹됨)", attemptList));
  }
  if (vm.errorText) {
    bodyNodes.push(drawerSection("오류 상세 (마스킹됨)", h("pre", { class: "drawer-code", text: vm.errorText })));
  }
  const safeId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(String(vm.id))
    : String(vm.id).replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
  openDrawer({
    eyebrow: `요청 로그 #${vm.id}`,
    title: vm.modelLabel ?? vm.ifaceLabel,
    subtitle: `${formatFullTitle(vm.timestamp) || vm.timeLabel} · ${vm.accountAlias ?? "계정 없음"}`,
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
  return h("span", { class: "tag-failover", text: count === 1 ? "페일오버" : `페일오버 ×${count}` });
}

function buildTimeCell(vm) {
  return h(
    "td",
    { class: "cell-time", title: vm.fullTimeTitle, dataset: { label: "시간" } },
    h("span", { class: "time-main", text: vm.timeLabel }),
    vm.dateLabel ? h("span", { class: "time-sub", text: vm.dateLabel }) : null,
  );
}

function buildModelCell(vm) {
  if (!vm.modelLabel) {
    return h("td", { class: "cell-model", dataset: { label: "모델" } }, h("span", { class: "model-text muted-dash", text: "–" }));
  }
  return h("td", { class: "cell-model", title: vm.modelLabel, dataset: { label: "모델" } }, h("span", { class: "model-text", text: vm.modelLabel }));
}

function buildAccountCell(vm) {
  return h(
    "td",
    { class: "cell-account", dataset: { label: "계정" } },
    vm.accountAlias ? h("span", { class: "acct-text", title: vm.accountAlias, text: vm.accountAlias }) : h("span", { class: "muted-dash", text: "–" }),
  );
}

function buildFailoverCell(vm) {
  return h("td", { class: "cell-failover", dataset: { label: "페일오버" } }, vm.failoverCount > 0 ? failoverBadge(vm.failoverCount) : h("span", { class: "muted-dash", text: "–" }));
}

function cachePill(vm) {
  return vm.cacheReused ? h("span", { class: "tag-cache", "aria-label": "세션 캐시 재사용", text: "캐시" }) : null;
}

function buildTokensCell(vm) {
  return h("td", { class: "cell-tokens", dataset: { label: "토큰" } }, h("span", { class: "tokens-wrap" }, tokenNodes(vm), cachePill(vm)));
}

function buildLatencyCell(vm) {
  const warn = vm.latencyMs !== null && vm.latencyMs > 5000;
  return h("td", { class: `cell-latency${warn ? " is-warn" : ""}`, dataset: { label: "지연" }, text: formatLatency(vm.latencyMs) });
}

function buildRow(vm) {
  const row = h(
    "tr",
    {
      class: "log-row is-clickable",
      tabIndex: 0,
      "aria-label": `${vm.timeLabel} ${vm.modelLabel ?? vm.ifaceLabel} ${vm.statusLabel} 상세 보기`,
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
    h("td", { class: "cell-iface", dataset: { label: "인터페이스" } }, h("span", { class: `tag-iface tag-iface--${vm.ifaceKey}`, text: vm.ifaceLabel })),
    buildModelCell(vm),
    buildAccountCell(vm),
    buildFailoverCell(vm),
    h("td", { class: "cell-status", dataset: { label: "상태" } }, pill(vm.statusPill, vm.statusLabel)),
    buildTokensCell(vm),
    buildLatencyCell(vm),
  );
  return row;
}

function buildTable(vms) {
  const colgroup = h("colgroup", {}, COLUMNS.map((column) => (column.width ? h("col", { style: { width: column.width } }) : h("col"))));
  const head = h("thead", {}, h("tr", {}, COLUMNS.map((column) => h("th", { scope: "col", text: column.label }))));
  const body = h("tbody", {}, vms.map((vm) => buildRow(vm)));
  return h(
    "div",
    { class: "table-wrapper", role: "region", tabIndex: 0, "aria-label": "요청 로그 목록" },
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
  if (!store.logsLoaded && !store.logsError) return "불러오는 중…";
  if (store.logsError && !store.logsLoaded) return "불러오지 못했습니다";
  if (store.logFilter === "all" && !store.logQuery.trim()) return `최근 ${filtered.length}건 · 자동 갱신`;
  return `${filtered.length}건 표시 · 전체 ${allVms.length}건`;
}

function buildToolbar(vms, filtered) {
  const disabled = !store.logsLoaded || store.logsError;
  const segmented = h("div", { class: "segmented", role: "group", "aria-label": "요청 로그 필터" });
  for (const filter of FILTERS) {
    segmented.append(
      h("button", {
        type: "button",
        class: "segmented__btn",
        "aria-pressed": store.logFilter === filter.key ? "true" : "false",
        text: filter.label,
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
    placeholder: "모델, 계정, 오류 검색…",
    "aria-label": "요청 로그 검색",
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
    h("p", { class: "empty-block__title", text: "조건에 맞는 요청이 없습니다" }),
    h("p", { class: "empty-block__body", text: isIssues ? "최근 호출 중 오류나 페일오버가 발생한 요청이 없습니다." : "필터나 검색어를 초기화해 전체 로그를 확인하세요." }),
  );
  wrap.append(
    makeButton({
      variant: "ghost",
      label: "전체 보기",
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
      emptyBlock({ title: "요청 로그를 불러오지 못했습니다", body: "게이트웨이 연결을 확인한 뒤 다시 시도하세요.", actionLabel: "다시 시도", onAction: () => actions.reloadLogs(true), iconName: "alert" }),
    );
  }
  if (vms.length === 0) {
    return h(
      "div",
      { class: "log-panel log-panel--state" },
      emptyBlock({ title: "아직 호출 기록이 없습니다", body: "클라이언트를 연결하고 첫 요청을 보내면 여기에 표시됩니다.", actionLabel: "API · 연동 보기", onAction: () => actions.setTab("clients") }),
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
    banners.append(buildBanner({ kind: "warning", text: "새 요청 로그를 불러오지 못했습니다.", actionLabel: "다시 시도", onAction: () => actions.reloadLogs(true) }));
  }
  const bodySlot = h("div", { id: "logs-body-slot" }, buildPanel(allVms, vms));
  clear(slot, toolbar, banners, bodySlot);
}
