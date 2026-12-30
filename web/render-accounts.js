import { h, clear, sk, pill, buildBanner, emptyBlock, makeButton } from "./dom.js";
import { gateMark, icon, spinner } from "./icons.js";
import { store, actions } from "./state.js";
import { formatClock, formatCompactNumber, formatFullTitle, formatLatency, formatNumber, formatRelativeTime, formatUsd } from "./format.js";
import { buildAccountVMs } from "./view-models.js";
import { buildAccountQuotas } from "./quota.js";
import { buildAccountControls, connectHostAccount, openEditDialog, refreshOne, togglePause } from "./accounts-actions.js";
import { openAddModal } from "./modal-add.js";
import { buildSparkBars } from "./charts.js";
import { closeDrawer, drawerKv, drawerSection, openDrawer } from "./drawer.js";
import { t } from "./i18n.js";

function strategyHint() {
  const strategy = store.settings?.strategy ?? store.overview?.settings?.strategy ?? "auto";
  if (strategy === "auto") return t("account.hintAuto");
  if (strategy === "highest_remaining") return t("account.hintHighest");
  if (strategy === "reset_drain") return t("account.hintResetDrain");
  return t("account.hintFillFirst");
}

function accountStatsMap() {
  const map = new Map();
  const rows = store.analytics24h?.byAccount;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row.accountId) map.set(row.accountId, row);
      else if (row.alias) map.set(`alias:${row.alias}`, row);
    }
  }
  return map;
}

function maxSlots() {
  return store.settings?.maxConcurrentPerAccount ?? store.overview?.settings?.maxConcurrentPerAccount ?? 2;
}

function openAccountInspector(vm, trigger) {
  const statsMap = accountStatsMap();
  const stats = statsMap.get(vm.account.id) ?? statsMap.get(`alias:${vm.alias}`) ?? null;
  const active = Number(vm.account.activeConcurrency ?? 0);
  const quota = vm.account.quota;
  const infoGrid = h(
    "dl",
    { class: "drawer-grid" },
    drawerKv(t("account.kvMode"), vm.kindLabel),
    drawerKv(t("account.kvStatus"), vm.status.label, { tone: vm.statusPill === "ok" ? "ok" : vm.statusPill === "danger" ? "danger" : null }),
    drawerKv(t("account.kvPriority"), `#${String(vm.priorityIndex + 1).padStart(2, "0")}`, { mono: true }),
    drawerKv(t("account.kvSlots"), `${active} / ${maxSlots()}`, { mono: true }),
    drawerKv(t("account.kvProxy"), vm.proxyLabel ?? t("account.kvDirect")),
    drawerKv(t("account.kvLastUsed"), vm.account.lastUsedAt ? formatRelativeTime(vm.account.lastUsedAt) : t("common.noRecord")),
  );
  const perfGrid = h(
    "dl",
    { class: "drawer-grid" },
    drawerKv(t("account.kvCalls24h"), t("common.callsUnit", { value: formatNumber(stats?.requests ?? 0) }), { mono: true }),
    drawerKv(t("account.kvSuccessRate"), stats && stats.requests > 0 ? `${Math.round(stats.successRatePct)}%` : "–", { mono: true }),
    drawerKv(t("account.kvTotalTokens"), formatCompactNumber(stats?.totalTokens ?? 0), { mono: true }),
    drawerKv(t("account.kvCacheReuse"), stats && stats.requests > 0 ? `${Math.round(stats.cacheHitRatePct)}%` : "–", { mono: true }),
    drawerKv(t("account.kvAvgLatency"), formatLatency(stats?.avgLatencyMs ?? null), { mono: true }),
    drawerKv(t("account.kvEstSavings"), formatUsd(stats?.estimatedSavedUsd ?? 0), { mono: true }),
  );
  const resetGrid = h(
    "dl",
    { class: "drawer-grid" },
    drawerKv(t("account.kvGemini5hReset"), quota?.gemini5h?.disabled ? t("common.unsupported") : quota?.gemini5h?.resetAt ? formatFullTitle(quota.gemini5h.resetAt) : t("common.noInfo"), { mono: true }),
    drawerKv(t("account.kvGeminiWkReset"), quota?.geminiWeekly?.resetAt ? formatFullTitle(quota.geminiWeekly.resetAt) : t("common.noInfo"), { mono: true }),
    drawerKv(t("account.kv3p5hReset"), quota?.thirdParty5h?.disabled ? t("common.unsupported") : quota?.thirdParty5h?.resetAt ? formatFullTitle(quota.thirdParty5h.resetAt) : t("common.noInfo"), { mono: true }),
    drawerKv(t("account.kvLastRefresh"), vm.account.lastRefreshAt ? formatFullTitle(vm.account.lastRefreshAt) : t("common.noRecord"), { mono: true }),
  );
  const bodyNodes = [drawerSection(t("account.secSummary"), infoGrid), drawerSection(t("account.secPerf"), perfGrid), drawerSection(t("account.secResets"), resetGrid)];
  if (vm.account.lastError) {
    bodyNodes.push(drawerSection(t("account.secError"), h("pre", { class: "drawer-code", text: vm.account.lastError })));
  }
  const paused = vm.account.status === "paused";
  const footerNodes = [
    makeButton({ variant: "secondary", iconName: "refresh", label: t("common.refresh"), onClick: () => { closeDrawer(); void refreshOne(vm); } }),
    makeButton({ variant: "secondary", iconName: paused ? "play" : "pause", label: paused ? t("common.resume") : t("common.pause"), onClick: () => { closeDrawer(); void togglePause(vm); } }),
    makeButton({ variant: "primary", iconName: "sliders", label: t("common.edit"), onClick: () => { closeDrawer(); openEditDialog(vm); } }),
  ];
  const safeAlias = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(vm.alias)
    : vm.alias.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
  openDrawer({
    eyebrow: t("account.inspectorEyebrow", { num: String(vm.priorityIndex + 1).padStart(2, "0") }),
    title: vm.alias,
    subtitle: t("account.inspectorSubtitle", { kind: vm.kindLabel, count: formatNumber(vm.account.requestCount ?? 0) }),
    bodyNodes,
    footerNodes,
    trigger,
    restoreFocusSelector: `.account-card[data-account-alias="${safeAlias}"] button[data-action="detail"]`,
  });
}

function buildTrafficMiniCard() {
  const report = store.analytics24h;
  const summary = report?.summary;
  const { svg, readout } = buildSparkBars(report?.timeseries ?? [], "requests");
  const totalCalls = summary ? t("common.callsCount", { value: formatNumber(summary.totalRequests) }) : "–";
  const totalTokens = summary ? t("common.tokensUnit", { value: formatCompactNumber(summary.totalTokens) }) : "–";
  const linkBtn = h(
    "button",
    { type: "button", class: "traffic-mini__link", onClick: () => actions.setTab("reports") },
    h("span", { text: t("account.viewReports") }),
    icon("arrow-right", 14),
  );
  return h(
    "section",
    { class: "traffic-mini", "aria-label": t("account.trafficAria") },
    h(
      "div",
      { class: "traffic-mini__meta" },
      h("div", { class: "traffic-mini__title-row" }, h("span", { class: "traffic-mini__title", text: t("account.trafficTitle") }), readout),
      h(
        "div",
        { class: "traffic-mini__stats mono" },
        h("span", { text: totalCalls }),
        h("span", { class: "dot-sep", "aria-hidden": "true", text: "·" }),
        h("span", { text: totalTokens }),
      ),
    ),
    h("div", { class: "traffic-mini__chart" }, svg),
    linkBtn,
  );
}

function metaRow(lastRefreshAt = store.lastRefreshAt) {
  const timeText = lastRefreshAt ? formatClock(lastRefreshAt) : "–";
  const prefix = store.globalRefreshFailed ? t("account.lastSuccess") : t("account.lastUpdated");
  return h(
    "div",
    { class: "pool-meta" },
    h("span", { class: "pool-meta__hint", text: strategyHint() }),
    h("span", { class: "pool-meta__time" }, `${prefix} `, h("span", { class: "mono", text: timeText })),
  );
}

function skeletonCard() {
  return h(
    "div",
    { class: "account-card", "aria-hidden": "true" },
    h("div", { class: "account-card__top" }, sk(32, 26, 6), sk(120, 16), sk(56, 20, 999)),
    h("div", { class: "account-card__body" }, sk("100%", 64, 6)),
    h("div", { class: "account-card__foot" }, sk(180, 12)),
  );
}

export function formatRowBannerText(banner) {
  if (!banner || typeof banner !== "object" || !banner.actionKey) {
    return "";
  }
  return t("account.actionFailed", { alias: banner.alias, action: t(banner.actionKey) });
}

function buildBanners() {
  const nodes = [];
  if (store.partialBanner) {
    nodes.push(
      buildBanner({
        kind: "warning",
        text: t("account.partialRefresh", { count: store.partialBanner.count }),
        actionLabel: t("common.retry"),
        onAction: () => actions.refreshAll(),
      }),
    );
  }
  if (store.rowBanner) {
    const bannerText = formatRowBannerText(store.rowBanner);
    nodes.push(
      buildBanner({
        kind: "warning",
        text: bannerText,
        actionLabel: t("common.retry"),
        onAction: () => {
          const retry = store.rowBanner?.retry;
          store.rowBanner = null;
          if (typeof retry === "function") retry();
          else actions.renderAccounts();
        },
      }),
    );
  }
  return nodes;
}

function buildTelemetryFooter(vm, stats, now) {
  const slots = `${Number(vm.account.activeConcurrency ?? 0)}/${maxSlots()}`;
  const reqs = stats?.requests ?? 0;
  const tokens = formatCompactNumber(stats?.totalTokens ?? 0);
  const cachePct = reqs > 0 ? `${Math.round(stats.cacheHitRatePct ?? 0)}%` : "0%";
  const usedLabel = vm.account.lastUsedAt ? formatRelativeTime(vm.account.lastUsedAt, now) : t("common.unused");
  const parts = [
    [t("account.slot"), slots],
    [t("account.calls24h"), t("common.callsUnit", { value: formatNumber(reqs) })],
    [t("account.tokens"), tokens],
    [t("account.cache"), cachePct],
    [t("account.recent"), usedLabel],
  ];
  return h(
    "div",
    { class: "account-card__foot" },
    parts.map(([label, value]) => h("span", { class: "acct-stat" }, h("span", { class: "acct-stat__label", text: label }), h("span", { class: "acct-stat__val mono", text: value }))),
  );
}

function buildCard(vm, total, statsMap, now, highlightAlias) {
  const busy = store.rowBusyIds.has(vm.account.id);
  const classes = ["account-card"];
  if (vm.priorityIndex === 0) classes.push("is-first");
  if (highlightAlias === vm.alias) classes.push("is-new");
  const card = h("article", { class: classes.join(" "), dataset: { accountAlias: vm.alias } });
  if (busy) card.setAttribute("aria-busy", "true");
  const priority = h("div", { class: "priority-chip", "aria-hidden": "true", text: String(vm.priorityIndex + 1).padStart(2, "0") });
  const chips = [h("span", { class: `chip chip--${vm.kind}`, text: vm.kindLabel }), pill(vm.statusPill, vm.status.label)];
  if (vm.proxyLabel) chips.push(h("span", { class: "chip chip--proxy", text: vm.proxyLabel }));
  const identity = h(
    "div",
    { class: "identity" },
    h("div", { class: "identity__row" }, h("span", { class: "identity__alias", title: vm.alias, text: vm.alias })),
    h("div", { class: "identity__chips" }, chips),
  );
  const controls = buildAccountControls(vm, total, openAccountInspector);
  const head = h("div", { class: "account-card__top" }, priority, identity, controls);
  const quotas = buildAccountQuotas(vm, { stale: store.staleIds.has(vm.account.id), now });
  const stats = statsMap.get(vm.account.id) ?? statsMap.get(`alias:${vm.alias}`) ?? null;
  card.append(head, quotas, buildTelemetryFooter(vm, stats, now));
  return card;
}

function buildEmptyPool() {
  const busy = store.hostConnecting;
  const panel = h("div", { class: "empty-pool" }, gateMark(32));
  if (busy) panel.setAttribute("aria-busy", "true");
  panel.append(
    h("p", { class: "empty-pool__title", text: t("account.emptyTitle") }),
    h("p", { class: "empty-pool__body", text: t("account.emptyBody") }),
    h("p", { class: "empty-pool__helper", text: t("account.emptyHelper") }),
  );
  if (store.hostConnectError) {
    const banner = buildBanner({
      kind: "error",
      text: t("account.emptyHostError"),
      actionLabel: t("common.retry"),
      onAction: () => connectHostAccount(),
    });
    banner.classList.add("empty-pool__banner");
    panel.append(banner);
  }
  const primary = makeButton({ variant: "primary", iconName: "plus", label: t("account.addIsolated"), onClick: () => openAddModal(primary), className: "btn--lg" });
  const secondary = makeButton({ variant: "secondary", label: busy ? t("account.connecting") : t("account.connectHost"), onClick: () => connectHostAccount(), className: "btn--lg" });
  if (busy) {
    primary.disabled = true;
    secondary.disabled = true;
    secondary.setAttribute("aria-busy", "true");
    clear(secondary, spinner(), h("span", { class: "btn__label", text: t("account.connecting") }));
  }
  panel.append(h("div", { class: "empty-pool__actions" }, primary, secondary));
  return panel;
}

function captureFocus(slot) {
  if (store.focusTarget) {
    const target = store.focusTarget;
    store.focusTarget = null;
    return target;
  }
  const active = document.activeElement;
  if (!active || !slot.contains(active)) return null;
  const card = active.closest(".account-card");
  const action = active.dataset ? active.dataset.action : null;
  return card && action ? { alias: card.dataset.accountAlias, action } : null;
}

function restoreFocus(slot, target) {
  if (!target) return;
  const card = [...slot.querySelectorAll(".account-card")].find((node) => node.dataset.accountAlias === target.alias);
  if (!card) return;
  const same = card.querySelector(`[data-action="${target.action}"]`);
  if (same && !same.disabled) { same.focus(); return; }
  if (target.action === "up" || target.action === "down") {
    const other = card.querySelector(`[data-action="${target.action === "up" ? "down" : "up"}"]`);
    if (other && !other.disabled) { other.focus(); return; }
  }
  const fallback = card.querySelector(".account-card__controls button:not(:disabled)");
  if (fallback) fallback.focus();
}

export function renderAccounts() {
  const slot = document.getElementById("accounts-slot");
  if (!slot) return;
  const focusTarget = captureFocus(slot);
  if (!store.accountsLoaded && !store.accountsError) {
    clear(slot, metaRow(), h("div", { class: "account-grid" }, [0, 1].map(() => skeletonCard())));
    return;
  }
  if (store.accountsError && store.accounts.length === 0) {
    clear(
      slot,
      h(
        "div",
        { class: "log-panel log-panel--state" },
        emptyBlock({ title: t("account.loadErrorTitle"), body: t("account.loadErrorBody"), actionLabel: t("common.retry"), onAction: () => actions.reloadAccounts(), iconName: "alert" }),
      ),
    );
    return;
  }
  if (store.accounts.length === 0) {
    clear(slot, buildTrafficMiniCard(), buildEmptyPool());
    return;
  }
  const now = Date.now();
  const vms = buildAccountVMs(store.accounts);
  const statsMap = accountStatsMap();
  const highlight = store.highlightAlias;
  store.highlightAlias = null;
  const grid = h("div", { class: "account-grid" }, vms.map((vm) => buildCard(vm, vms.length, statsMap, now, highlight)));
  clear(slot, buildTrafficMiniCard(), metaRow(), h("div", { class: "account-banners" }, buildBanners()), grid);
  restoreFocus(slot, focusTarget);
}
