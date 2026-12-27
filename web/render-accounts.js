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

function strategyHint() {
  const strategy = store.settings?.strategy ?? store.overview?.settings?.strategy ?? "auto";
  if (strategy === "auto") return "자동 최적화 · 대화 유지, 초기화 임박 우선, 혼잡·한도 도달 시 우회";
  if (strategy === "highest_remaining") return "잔여량 최대 · 여유가 가장 많은 계정 우선 사용";
  if (strategy === "reset_drain") return "Reset-Drain · 초기화가 임박한 계정부터 소진";
  return "Fill-First · 우선순위 순서대로 잔여량 사용";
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
    drawerKv("모드", vm.kindLabel),
    drawerKv("상태", vm.status.label, { tone: vm.statusPill === "ok" ? "ok" : vm.statusPill === "danger" ? "danger" : null }),
    drawerKv("우선순위", `#${String(vm.priorityIndex + 1).padStart(2, "0")}`, { mono: true }),
    drawerKv("동시 슬롯", `${active} / ${maxSlots()}`, { mono: true }),
    drawerKv("프록시", vm.proxyLabel ?? "직접 연결"),
    drawerKv("최근 사용", vm.account.lastUsedAt ? formatRelativeTime(vm.account.lastUsedAt) : "기록 없음"),
  );
  const perfGrid = h(
    "dl",
    { class: "drawer-grid" },
    drawerKv("24시간 호출", `${formatNumber(stats?.requests ?? 0)}건`, { mono: true }),
    drawerKv("성공률", stats && stats.requests > 0 ? `${Math.round(stats.successRatePct)}%` : "–", { mono: true }),
    drawerKv("토큰 합계", formatCompactNumber(stats?.totalTokens ?? 0), { mono: true }),
    drawerKv("캐시 재사용", stats && stats.requests > 0 ? `${Math.round(stats.cacheHitRatePct)}%` : "–", { mono: true }),
    drawerKv("평균 지연", formatLatency(stats?.avgLatencyMs ?? null), { mono: true }),
    drawerKv("추정 절약액", formatUsd(stats?.estimatedSavedUsd ?? 0), { mono: true }),
  );
  const resetGrid = h(
    "dl",
    { class: "drawer-grid" },
    drawerKv("Gemini 5시간 초기화", quota?.gemini5h?.resetAt ? formatFullTitle(quota.gemini5h.resetAt) : "정보 없음", { mono: true }),
    drawerKv("Gemini 주간 초기화", quota?.geminiWeekly?.resetAt ? formatFullTitle(quota.geminiWeekly.resetAt) : "정보 없음", { mono: true }),
    drawerKv("3P 5시간 초기화", quota?.thirdParty5h?.disabled ? "미지원" : quota?.thirdParty5h?.resetAt ? formatFullTitle(quota.thirdParty5h.resetAt) : "정보 없음", { mono: true }),
    drawerKv("최근 쿼터 확인", vm.account.lastRefreshAt ? formatFullTitle(vm.account.lastRefreshAt) : "기록 없음", { mono: true }),
  );
  const bodyNodes = [drawerSection("계정 요약", infoGrid), drawerSection("24시간 실적", perfGrid), drawerSection("쿼터 초기화 일정", resetGrid)];
  if (vm.account.lastError) {
    bodyNodes.push(drawerSection("최근 오류", h("pre", { class: "drawer-code", text: vm.account.lastError })));
  }
  const paused = vm.account.status === "paused";
  const footerNodes = [
    makeButton({ variant: "secondary", iconName: "refresh", label: "새로고침", onClick: () => { closeDrawer(); void refreshOne(vm); } }),
    makeButton({ variant: "secondary", iconName: paused ? "play" : "pause", label: paused ? "재개" : "일시정지", onClick: () => { closeDrawer(); void togglePause(vm); } }),
    makeButton({ variant: "primary", iconName: "sliders", label: "설정 편집", onClick: () => { closeDrawer(); openEditDialog(vm); } }),
  ];
  const safeAlias = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(vm.alias)
    : vm.alias.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
  openDrawer({
    eyebrow: `계정 #${String(vm.priorityIndex + 1).padStart(2, "0")}`,
    title: vm.alias,
    subtitle: `${vm.kindLabel} · 누적 호출 ${formatNumber(vm.account.requestCount ?? 0)}건`,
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
  const totalCalls = summary ? `${formatNumber(summary.totalRequests)}건` : "–";
  const totalTokens = summary ? `${formatCompactNumber(summary.totalTokens)} 토큰` : "–";
  const linkBtn = h(
    "button",
    { type: "button", class: "traffic-mini__link", onClick: () => actions.setTab("reports") },
    h("span", { text: "리포트 보기" }),
    icon("arrow-right", 14),
  );
  return h(
    "section",
    { class: "traffic-mini", "aria-label": "최근 24시간 트래픽 요약" },
    h(
      "div",
      { class: "traffic-mini__meta" },
      h("div", { class: "traffic-mini__title-row" }, h("span", { class: "traffic-mini__title", text: "24시간 트래픽" }), readout),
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
  const prefix = store.globalRefreshFailed ? "갱신 실패 · 마지막 성공" : "마지막 갱신";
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

function buildBanners() {
  const nodes = [];
  if (store.partialBanner) {
    nodes.push(
      buildBanner({
        kind: "warning",
        text: `일부 계정의 쿼터를 갱신하지 못했습니다. (${store.partialBanner.count}개)`,
        actionLabel: "다시 시도",
        onAction: () => actions.refreshAll(),
      }),
    );
  }
  if (store.rowBanner) {
    nodes.push(
      buildBanner({
        kind: "warning",
        text: store.rowBanner.text,
        actionLabel: "다시 시도",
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
  const usedLabel = vm.account.lastUsedAt ? formatRelativeTime(vm.account.lastUsedAt, now) : "미사용";
  const parts = [
    ["슬롯", slots],
    ["24h 호출", `${formatNumber(reqs)}건`],
    ["토큰", tokens],
    ["캐시", cachePct],
    ["최근", usedLabel],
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
    h("p", { class: "empty-pool__title", text: "연결된 계정이 없습니다" }),
    h("p", { class: "empty-pool__body", text: "이 Mac의 공식 Antigravity CLI 계정을 연결하거나, 별도의 격리 계정으로 로그인하세요." }),
    h("p", { class: "empty-pool__helper", text: "격리 계정은 별도 프로필에 로그인해 쿠키가 섞이지 않습니다." }),
  );
  if (store.hostConnectError) {
    const banner = buildBanner({
      kind: "error",
      text: "현재 호스트 계정을 연결하지 못했습니다. Antigravity CLI에 로그인되어 있는지 확인하세요.",
      actionLabel: "다시 시도",
      onAction: () => connectHostAccount(),
    });
    banner.classList.add("empty-pool__banner");
    panel.append(banner);
  }
  const primary = makeButton({ variant: "primary", iconName: "plus", label: "새 격리 계정 로그인", onClick: () => openAddModal(primary), className: "btn--lg" });
  const secondary = makeButton({ variant: "secondary", label: busy ? "연결 중…" : "현재 호스트 계정 연결", onClick: () => connectHostAccount(), className: "btn--lg" });
  if (busy) {
    primary.disabled = true;
    secondary.disabled = true;
    secondary.setAttribute("aria-busy", "true");
    clear(secondary, spinner(), h("span", { class: "btn__label", text: "연결 중…" }));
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
        emptyBlock({ title: "계정 목록을 불러오지 못했습니다", body: "게이트웨이 연결을 확인한 뒤 다시 시도하세요.", actionLabel: "다시 시도", onAction: () => actions.reloadAccounts(), iconName: "alert" }),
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
