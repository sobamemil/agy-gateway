import { h, clear, iconButton } from "./dom.js";
import { spinner } from "./icons.js";
import { showToast } from "./toast.js";
import { store, actions } from "./state.js";
import { buildAccountVMs } from "./view-models.js";
import * as api from "./api.js";
import { openEditDialog, openDeleteDialog } from "./modal-edit.js";
import { openAddModal } from "./modal-add.js";
import { t } from "./i18n.js";

function findCard(alias) {
  const slot = document.getElementById("accounts-slot");
  if (!slot) {
    return null;
  }
  return [...slot.querySelectorAll(".account-card")].find((card) => card.dataset.accountAlias === alias) ?? null;
}

function setCardBusy(alias, busy) {
  const card = findCard(alias);
  if (!card) {
    return;
  }
  if (busy) {
    card.setAttribute("aria-busy", "true");
  } else {
    card.removeAttribute("aria-busy");
  }
  for (const button of card.querySelectorAll(".account-card__controls button")) {
    button.disabled = busy;
  }
}

function replaceAccount(updated) {
  if (!updated || typeof updated !== "object") {
    actions.reloadAccounts();
    return;
  }
  const index = store.accounts.findIndex((account) => account.id === updated.id);
  if (index === -1) {
    actions.reloadAccounts();
    return;
  }
  const next = [...store.accounts];
  next[index] = updated;
  store.accounts = next;
  actions.renderAccounts();
  actions.renderKpis();
}

/** Apply a PATCH response account (edit dialog) without a full reload. */
export function applyAccountUpdate(updated) {
  replaceAccount(updated);
}

function refreshButton(name, label, action, handler, { danger = false, disabled = false, spinnerBusy = false } = {}) {
  const button = iconButton({ name, label, onClick: handler, danger, disabled, data: { action } });
  if (spinnerBusy) {
    clear(button, spinner());
  }
  return button;
}

export function buildAccountControls(vm, total, onInspect = null) {
  const id = vm.account.id;
  const busy = store.rowBusyIds.has(id);
  const refreshing = store.rowRefreshingIds.has(id) || Boolean(vm.account.refreshing);
  const up = refreshButton("arrow-up", t("account.moveUp"), "up", () => moveAccount(vm, -1), { disabled: busy || vm.priorityIndex === 0 });
  const down = refreshButton("arrow-down", t("account.moveDown"), "down", () => moveAccount(vm, 1), { disabled: busy || vm.priorityIndex === total - 1 });
  const refresh = refreshButton("refresh", refreshing ? t("account.refreshingQuota") : t("account.refreshQuota"), "refresh", () => refreshOne(vm), { disabled: busy || refreshing, spinnerBusy: refreshing });
  const paused = vm.account.status === "paused";
  const pause = refreshButton(paused ? "play" : "pause", paused ? t("common.resume") : t("common.pause"), "pause", () => togglePause(vm), { disabled: busy });
  const detail = onInspect ? refreshButton("info", t("common.detail"), "detail", (event) => onInspect(vm, event.currentTarget), { disabled: false }) : null;
  const edit = refreshButton("sliders", t("account.editSettings"), "edit", () => openEditDialog(vm), { disabled: busy });
  const remove = refreshButton("trash", t("account.deleteAccount"), "delete", () => openDeleteDialog(vm), { danger: true, disabled: busy });
  refresh.dataset.tip = refresh.getAttribute("aria-label");
  refresh.title = refresh.getAttribute("aria-label");
  return h("div", { class: "account-card__controls" }, up, down, refresh, pause, detail, edit, remove);
}

export async function moveAccount(vm, delta) {
  const ordered = buildAccountVMs(store.accounts);
  const index = ordered.findIndex((entry) => entry.account.id === vm.account.id);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= ordered.length) {
    return;
  }
  const ids = ordered.map((entry) => entry.account.id);
  [ids[index], ids[target]] = [ids[target], ids[index]];
  store.rowBanner = null;
  store.focusTarget = { alias: vm.alias, action: delta < 0 ? "up" : "down" };
  setCardBusy(vm.alias, true);
  const result = await api.reorderAccounts(ids);
  if (result.ok && Array.isArray(result.data.accounts)) {
    store.accounts = result.data.accounts;
    actions.renderAccounts();
    actions.renderKpis();
    return;
  }
  store.rowBanner = { text: t("account.actionFailed", { alias: vm.alias, action: t("account.actionReorder") }), retry: () => moveAccount(vm, delta) };
  actions.renderAccounts();
}

export async function togglePause(vm) {
  const nextStatus = vm.account.status === "paused" ? "ok" : "paused";
  const actionKey = nextStatus === "paused" ? "account.actionPause" : "account.actionResume";
  store.rowBanner = null;
  store.focusTarget = { alias: vm.alias, action: "pause" };
  setCardBusy(vm.alias, true);
  const result = await api.patchAccount(vm.account.id, { status: nextStatus });
  if (result.ok && result.data.account) {
    replaceAccount(result.data.account);
    return;
  }
  store.rowBanner = { text: t("account.actionFailed", { alias: vm.alias, action: t(actionKey) }), retry: () => togglePause(vm) };
  actions.renderAccounts();
}

export async function refreshOne(vm) {
  if (store.rowRefreshingIds.has(vm.account.id)) {
    return;
  }
  store.rowRefreshingIds.add(vm.account.id);
  actions.renderAccounts();
  const result = await api.refreshAccount(vm.account.id);
  store.rowRefreshingIds.delete(vm.account.id);
  if (result.ok && result.data.account) {
    const updated = result.data.account;
    if (result.data.ok) {
      store.staleIds.delete(vm.account.id);
    } else {
      store.staleIds.add(vm.account.id);
    }
    const index = store.accounts.findIndex((account) => account.id === updated.id);
    if (index !== -1) {
      const next = [...store.accounts];
      next[index] = updated;
      store.accounts = next;
    }
  } else {
    if (result.status === 0) {
      actions.markOffline();
    }
    store.staleIds.add(vm.account.id);
  }
  actions.renderAccounts();
  actions.renderKpis();
}

export async function connectHostAccount() {
  if (store.hostConnecting) {
    return;
  }
  store.hostConnecting = true;
  store.hostConnectError = false;
  actions.renderAccounts();
  const result = await api.importHostAccount();
  store.hostConnecting = false;
  if (result.ok && result.data.ok && result.data.account) {
    const account = result.data.account;
    store.hostConnectError = false;
    if (result.data.warning) {
      store.staleIds.add(account.id);
    }
    store.highlightAlias = account.alias;
    showToast(t("account.hostConnected"), "success");
    actions.afterAccountAdded(account.alias);
    return;
  }
  if (result.status === 0) {
    actions.markOffline();
  }
  store.hostConnectError = true;
  actions.renderAccounts();
}

export { openEditDialog, openDeleteDialog, openAddModal };
