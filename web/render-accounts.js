import { h, clear, sk, pill, buildBanner, emptyBlock, makeButton } from "./dom.js";
import { gateMark, spinner } from "./icons.js";
import { store, actions } from "./state.js";
import { formatClock } from "./format.js";
import { buildAccountVMs } from "./view-models.js";
import { buildAccountQuotas } from "./quota.js";
import { buildAccountControls, connectHostAccount } from "./accounts-actions.js";
import { openAddModal } from "./modal-add.js";

function strategyHint() {
  const strategy = store.settings?.strategy ?? store.overview?.settings?.strategy ?? "auto";
  if (strategy === "auto") {
    return "자동 최적화 · 대화 유지, 초기화 임박 우선, 혼잡·한도 도달 시 자동 우회합니다.";
  }
  if (strategy === "highest_remaining") {
    return "우선순위는 동률일 때만 사용합니다. 잔여량이 가장 많은 계정을 먼저 씁니다.";
  }
  if (strategy === "reset_drain") {
    return "초기화가 임박한 계정부터 남은 잔여량을 먼저 씁니다.";
  }
  return "우선순위 순 · 위에서부터 잔여량을 사용합니다.";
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

function skeletonService() {
  return h(
    "div",
    { class: "service" },
    h("div", { class: "service__head" }, sk(56, 12)),
    h(
      "div",
      { class: "service__bars" },
      [0, 1].map(() => h("div", {}, sk("100%", 5, 2), h("div", { style: { height: "11px" } }), sk("62%", 10))),
    ),
  );
}

function skeletonCard() {
  const controls = h(
    "div",
    { class: "account-card__controls" },
    [0, 1, 2, 3, 4, 5].map(() => sk(24, 24, 12)),
  );
  return h(
    "div",
    { class: "account-card", "aria-hidden": "true" },
    sk(32, 28, 6),
    h("div", {}, sk(120, 14), h("div", { style: { height: "8px" } }), sk(84, 20)),
    h("div", { class: "quotas" }, skeletonService(), h("div", { class: "quotas__divider" }), skeletonService()),
    controls,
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
          if (typeof retry === "function") {
            retry();
          } else {
            actions.renderAccounts();
          }
        },
      }),
    );
  }
  return nodes;
}

function buildCard(vm, total, now, highlightAlias) {
  const busy = store.rowBusyIds.has(vm.account.id);
  const classes = ["account-card"];
  if (vm.priorityIndex === 0) {
    classes.push("is-first");
  }
  if (highlightAlias === vm.alias) {
    classes.push("is-new");
  }
  const card = h("article", { class: classes.join(" "), dataset: { accountAlias: vm.alias } });
  if (busy) {
    card.setAttribute("aria-busy", "true");
  }
  const priority = h("div", { class: "priority-chip", "aria-hidden": "true", text: String(vm.priorityIndex + 1).padStart(2, "0") });
  const chips = [h("span", { class: `chip chip--${vm.kind}`, text: vm.kindLabel }), pill(vm.statusPill, vm.status.label)];
  if (vm.proxyLabel) {
    chips.push(h("span", { class: "chip chip--proxy", text: vm.proxyLabel }));
  }
  const identity = h(
    "div",
    { class: "identity" },
    h(
      "div",
      { class: "identity__row" },
      h("span", { class: "identity__alias", title: vm.alias, text: vm.alias }),
      h("span", { class: "identity__status-mobile" }, pill(vm.statusPill, vm.status.label)),
    ),
    h("div", { class: "identity__chips" }, chips),
  );
  const quotas = buildAccountQuotas(vm, { stale: store.staleIds.has(vm.account.id), now });
  const controls = buildAccountControls(vm, total);
  card.append(priority, identity, quotas, controls);
  return card;
}

function buildEmptyPool() {
  const busy = store.hostConnecting;
  const panel = h("div", { class: "empty-pool" }, gateMark(32));
  if (busy) {
    panel.setAttribute("aria-busy", "true");
  }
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
  const primary = makeButton({
    variant: "primary",
    iconName: "plus",
    label: "새 격리 계정 로그인",
    onClick: () => openAddModal(primary),
    className: "btn--lg",
  });
  const secondary = makeButton({
    variant: "secondary",
    label: busy ? "연결 중…" : "현재 호스트 계정 연결",
    onClick: () => connectHostAccount(),
    className: "btn--lg",
  });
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
  if (!active || !slot.contains(active)) {
    return null;
  }
  const card = active.closest(".account-card");
  const action = active.dataset ? active.dataset.action : null;
  if (card && action) {
    return { alias: card.dataset.accountAlias, action };
  }
  return null;
}

function restoreFocus(slot, target) {
  if (!target) {
    return;
  }
  const card = [...slot.querySelectorAll(".account-card")].find((node) => node.dataset.accountAlias === target.alias);
  if (!card) {
    return;
  }
  const same = card.querySelector(`[data-action="${target.action}"]`);
  if (same && !same.disabled) {
    same.focus();
    return;
  }
  if (target.action === "up" || target.action === "down") {
    const other = card.querySelector(`[data-action="${target.action === "up" ? "down" : "up"}"]`);
    if (other && !other.disabled) {
      other.focus();
      return;
    }
  }
  const fallback = card.querySelector(".account-card__controls button:not(:disabled)");
  if (fallback) {
    fallback.focus();
  }
}

export function renderAccounts() {
  const slot = document.getElementById("accounts-slot");
  if (!slot) {
    return;
  }
  const focusTarget = captureFocus(slot);
  if (!store.accountsLoaded && !store.accountsError) {
    const skeletonMeta = h("div", { class: "pool-meta" }, h("span", { class: "pool-meta__hint", text: "불러오는 중…" }));
    clear(slot, skeletonMeta, h("div", { class: "account-list" }, [0, 1, 2].map(() => skeletonCard())));
    return;
  }
  if (store.accountsError && store.accounts.length === 0) {
    clear(
      slot,
      h(
        "div",
        { class: "log-panel log-panel--state" },
        emptyBlock({
          title: "계정 목록을 불러오지 못했습니다",
          body: "게이트웨이 연결을 확인한 뒤 다시 시도하세요.",
          actionLabel: "다시 시도",
          onAction: () => actions.reloadAccounts(),
          iconName: "alert",
        }),
      ),
    );
    return;
  }
  if (store.accounts.length === 0) {
    clear(slot, buildEmptyPool());
    return;
  }
  const now = Date.now();
  const vms = buildAccountVMs(store.accounts);
  const highlight = store.highlightAlias;
  store.highlightAlias = null;
  const list = h("div", { class: "account-list" }, vms.map((vm) => buildCard(vm, vms.length, now, highlight)));
  clear(slot, metaRow(), h("div", { class: "account-banners" }, buildBanners()), list);
  restoreFocus(slot, focusTarget);
}
