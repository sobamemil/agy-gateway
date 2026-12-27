import { h, clear, sk, pill, buildBanner, emptyBlock, makeButton } from "./dom.js";
import { store, actions } from "./state.js";
import { formatLatency, formatNumber } from "./format.js";
import { buildLogVM, filterLogs, sortLogsNewestFirst } from "./view-models.js";

const FILTERS = [
  { key: "all", label: "전체" },
  { key: "openai", label: "OpenAI /v1" },
  { key: "acp", label: "ACP" },
  { key: "issues", label: "오류·페일오버" },
];

const COLUMNS = [
  { label: "시간", width: "88px" },
  { label: "인터페이스", width: "108px" },
  { label: "모델", width: null },
  { label: "라우팅 계정", width: null },
  { label: "페일오버", width: "96px" },
  { label: "상태", width: "104px" },
  { label: "토큰 (입력·출력·캐시)", width: "224px" },
  { label: "지연", width: "84px" },
];

function tokenNodes(vm) {
  if (vm.tokensEmpty) {
    return [h("span", { class: "muted-dash", text: "–" })];
  }
  const fmt = (value) => (value === null ? "–" : formatNumber(value));
  const nodes = [];
  const parts = [fmt(vm.tokens.input), fmt(vm.tokens.output), fmt(vm.tokens.cache)];
  parts.forEach((part, index) => {
    if (index > 0) {
      nodes.push(h("span", { class: "token-dot", text: " · " }));
    }
    nodes.push(h("span", { text: part }));
  });
  return nodes;
}

function failoverBadge(count) {
  const label = count === 1 ? "페일오버" : `페일오버 ×${count}`;
  return h("span", { class: "tag-failover", text: label });
}

function buildTimeCell(vm) {
  const mobile = h(
    "span",
    { class: "mobile-time m-only" },
    `${vm.timeLabel} `,
    vm.dateLabel ? h("span", { text: `· ${vm.dateLabel}` }) : null,
  );
  return h(
    "td",
    { class: "cell-time", title: vm.fullTimeTitle },
    h("span", { class: "d-only" }, h("span", { class: "time-main", text: vm.timeLabel }), vm.dateLabel ? h("span", { class: "time-sub", text: vm.dateLabel }) : null),
    mobile,
  );
}

function buildModelCell(vm) {
  if (!vm.modelLabel) {
    return h("td", { class: "cell-model" }, h("span", { class: "model-text muted-dash", text: "–" }));
  }
  return h("td", { class: "cell-model", title: vm.modelLabel }, h("span", { class: "model-text", text: vm.modelLabel }));
}

function buildAccountCell(vm) {
  const desktop = h("span", { class: "d-only" });
  const mobile = h("span", { class: "m-only" }, h("span", { class: "acct-prefix", text: "라우팅 → " }));
  if (vm.accountAlias) {
    desktop.append(h("span", { class: "acct-text", title: vm.accountAlias, text: vm.accountAlias }));
    mobile.append(h("span", { class: "acct-value", text: vm.accountAlias }));
  } else {
    desktop.append(h("span", { class: "muted-dash", text: "–" }));
    mobile.append(h("span", { class: "muted-dash", text: "–" }));
  }
  return h("td", { class: "cell-account" }, desktop, mobile);
}

function buildFailoverCell(vm) {
  const desktop = h("span", { class: "d-only" }, vm.failoverCount > 0 ? failoverBadge(vm.failoverCount) : h("span", { class: "muted-dash", text: "–" }));
  const mobile = h("span", { class: "m-only" }, vm.failoverCount > 0 ? failoverBadge(vm.failoverCount) : null);
  return h("td", { class: "cell-failover" }, desktop, mobile);
}

function cachePill(vm) {
  if (!vm.cacheReused) {
    return null;
  }
  return h("span", { class: "tag-cache", "aria-label": "세션 캐시 재사용", text: "캐시" });
}

function buildTokensCell(vm) {
  const desktop = h("span", { class: "d-only tokens-wrap" }, tokenNodes(vm), cachePill(vm));
  const mobile = h(
    "span",
    { class: "m-only tokens-wrap" },
    h("span", { class: "m-label", text: "토큰 " }),
    h("span", { class: "mobile-tokens", "aria-label": "토큰 입력·출력·캐시" }, tokenNodes(vm)),
    cachePill(vm),
  );
  return h("td", { class: "cell-tokens" }, desktop, mobile);
}

function buildLatencyCell(vm) {
  const warn = vm.latencyMs !== null && vm.latencyMs > 5000;
  return h("td", { class: `cell-latency${warn ? " is-warn" : ""}`, text: formatLatency(vm.latencyMs) });
}

function buildRow(vm) {
  return h(
    "tr",
    { class: "log-row", dataset: { logId: vm.id } },
    buildTimeCell(vm),
    h("td", { class: "cell-iface" }, h("span", { class: `tag-iface tag-iface--${vm.ifaceKey}`, text: vm.ifaceLabel })),
    buildModelCell(vm),
    buildAccountCell(vm),
    buildFailoverCell(vm),
    h("td", { class: "cell-status" }, pill(vm.statusPill, vm.statusLabel)),
    buildTokensCell(vm),
    buildLatencyCell(vm),
  );
}

function buildTable(vms) {
  const colgroup = h("colgroup", {}, COLUMNS.map((column) => (column.width ? h("col", { style: { width: column.width } }) : h("col"))));
  const head = h("thead", {}, h("tr", {}, COLUMNS.map((column) => h("th", { scope: "col", text: column.label }))));
  const body = h("tbody", {}, vms.map((vm) => buildRow(vm)));
  return h("div", { class: "log-scroll" }, h("table", { class: "log-table" }, colgroup, head, body));
}

function buildSkeleton() {
  const rows = [0, 1, 2, 3, 4, 5].map(() =>
    h(
      "div",
      { class: "log-skeleton__row", "aria-hidden": "true" },
      sk(72, 12),
      sk(54, 20),
      sk(140, 12),
      sk(220, 12),
    ),
  );
  return h("div", { class: "log-panel log-panel--state" }, rows);
}

function buildToolbar(vms, filtered) {
  const disabled = !store.logsLoaded || store.logsError;
  const segmented = h("div", { class: "segmented", role: "group", "aria-label": "호출 로그 필터" });
  for (const filter of FILTERS) {
    const button = h("button", {
      type: "button",
      class: "segmented__btn",
      "aria-pressed": store.logFilter === filter.key ? "true" : "false",
      text: filter.label,
      disabled,
      onClick: () => {
        store.logFilter = filter.key;
        actions.renderLogs();
      },
    });
    segmented.append(button);
  }
  let meta;
  if (!store.logsLoaded && !store.logsError) {
    meta = h("span", { class: "log-meta", text: "불러오는 중…" });
  } else if (store.logsError && !store.logsLoaded) {
    meta = h("span", { class: "log-meta", text: "불러오지 못했습니다" });
  } else if (store.logFilter === "all") {
    meta = h("span", { class: "log-meta" }, `최근 ${filtered.length}건`, h("span", { class: "meta-auto", text: " · 자동 갱신" }));
  } else {
    meta = h("span", { class: "log-meta", text: `${filtered.length}건 표시 · 전체 ${vms.length}건` });
  }
  return h("div", { class: "log-toolbar" }, segmented, meta);
}

function filterEmptyBlock() {
  const isIssues = store.logFilter === "issues";
  const wrap = h(
    "div",
    { class: "empty-block" },
    h("p", { class: "empty-block__title", text: "조건에 맞는 호출이 없습니다" }),
    h("p", { class: "empty-block__body", text: isIssues ? "최근 호출 중 오류나 페일오버가 발생한 요청이 없습니다." : "다른 인터페이스를 선택하거나 전체 로그를 확인하세요." }),
  );
  wrap.append(makeButton({ variant: "ghost", label: "전체 보기", className: "empty-block__action", onClick: () => { store.logFilter = "all"; actions.renderLogs(); } }));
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
      emptyBlock({
        title: "호출 로그를 불러오지 못했습니다",
        body: "게이트웨이 연결을 확인한 뒤 다시 시도하세요.",
        actionLabel: "다시 시도",
        onAction: () => actions.reloadLogs(true),
        iconName: "alert",
      }),
    );
  }
  if (vms.length === 0) {
    return h(
      "div",
      { class: "log-panel log-panel--state" },
      emptyBlock({
        title: "아직 호출 기록이 없습니다",
        body: "클라이언트를 연결하고 첫 요청을 보내면 여기에 표시됩니다.",
        actionLabel: "클라이언트 연결 보기",
        onAction: () => actions.setTab("clients"),
      }),
    );
  }
  if (filtered.length === 0) {
    return h("div", { class: "log-panel log-panel--state" }, filterEmptyBlock());
  }
  return h("div", { class: "log-panel" }, buildTable(filtered));
}

export function renderLogs() {
  const slot = document.getElementById("logs-slot");
  if (!slot) {
    return;
  }
  const allVms = sortLogsNewestFirst(store.logs.map((log) => buildLogVM(log)));
  const vms = filterLogs(allVms, store.logFilter);
  const toolbar = buildToolbar(allVms, vms);
  const banners = h("div", { class: "log-banners" });
  if (store.logsPollError && store.logsLoaded && store.logs.length > 0) {
    banners.append(buildBanner({ kind: "warning", text: "새 호출 로그를 불러오지 못했습니다.", actionLabel: "다시 시도", onAction: () => actions.reloadLogs(true) }));
  }
  clear(slot, toolbar, banners, buildPanel(store.logs, vms));
}
