import { h, clear, sk, buildBanner } from "./dom.js";
import { icon, spinner } from "./icons.js";
import { showToast } from "./toast.js";
import { store, actions, DEFAULT_SETTINGS } from "./state.js";
import * as api from "./api.js";
import { strategyShort, isStrategyMono } from "./format.js";
import { renderKpis } from "./render-kpi.js";
import { renderAccounts } from "./render-accounts.js";
import { renderLogs } from "./render-logs.js";
import { renderSettings, draftFromSettings } from "./render-settings.js";
import { reloadSettings, resetSettingsDraft, saveSettings } from "./settings-actions.js";
import { renderClients } from "./render-clients.js";
import { openAddModal } from "./modal-add.js";
import { applyAccountUpdate } from "./accounts-actions.js";

const TAB_ORDER = ["accounts", "logs", "settings", "clients"];
const TAB_HASH = { accounts: "#accounts", logs: "#logs", settings: "#settings", clients: "#clients" };
const POLL_LOG_LIMIT = 500;
const OFFLINE_RETRY_MS = 10_000;
let pollTimer = null;
let booting = false;

function el(id) {
  return document.getElementById(id);
}

function tabFromHash() {
  const raw = location.hash.replace(/^#/, "");
  return TAB_ORDER.includes(raw) ? raw : "accounts";
}

function setTab(tab, { focus = false, replaceHash = true } = {}) {
  const next = TAB_ORDER.includes(tab) ? tab : "accounts";
  store.activeTab = next;
  for (const key of TAB_ORDER) {
    const button = el(`tab-${key}`);
    const panel = el(`panel-${key}`);
    const selected = key === next;
    button.setAttribute("aria-selected", selected ? "true" : "false");
    button.tabIndex = selected ? 0 : -1;
    panel.hidden = !selected;
    if (selected && focus) {
      button.focus();
    }
  }
  if (replaceHash && location.hash !== TAB_HASH[next]) {
    history.replaceState(null, "", TAB_HASH[next]);
  }
  if (next === "accounts") {
    renderAccounts();
  } else if (next === "logs") {
    renderLogs();
  } else if (next === "settings") {
    renderSettings();
  } else if (next === "clients") {
    renderClients();
  }
}

function updateTabDot() {
  const dot = el("tab-settings-dot");
  if (dot) {
    dot.hidden = !store.settingsDirty;
  }
  const count = el("tab-accounts-count");
  if (count) {
    count.textContent = store.accountsLoaded ? String(store.accounts.length) : "";
  }
}

function renderGlobalBanner() {
  const slot = el("global-banner");
  if (!slot) {
    return;
  }
  if (store.globalError) {
    clear(
      slot,
      buildBanner({
        kind: "error",
        text: "게이트웨이에 연결할 수 없습니다. 이 Mac에서 게이트웨이가 실행 중인지 확인하세요.",
        actionLabel: "다시 연결",
        onAction: () => void boot(),
      }),
    );
  } else {
    clear(slot);
  }
}

function setOnline(online) {
  store.online = online;
  store.globalError = online === false;
  const loopback = el("loopback");
  if (loopback) {
    loopback.dataset.state = online === null ? "pending" : online ? "connected" : "disconnected";
  }
  const label = el("loopback-label");
  if (label) {
    label.textContent = online === null ? "확인 중" : online ? "공식 CLI 직결" : "연결 끊김";
  }
  renderGlobalBanner();
  renderHeader();
}

function renderHeader() {
  const refreshButton = el("refresh-all-btn");
  const addButton = el("add-account-btn");
  const addLead = el("add-account-lead");
  if (addLead && addLead.childElementCount === 0) {
    addLead.append(icon("plus", 14));
  }
  const strategyButton = el("strategy-btn");
  const strategyValue = el("strategy-value");
  const strategy = store.settings?.strategy ?? store.overview?.settings?.strategy ?? null;
  if (strategy) {
    strategyValue.className = `strategy__value${isStrategyMono(strategy) ? " is-mono" : ""}`;
    strategyValue.textContent = strategyShort(strategy);
    strategyButton.setAttribute("aria-label", `라우팅 설정 열기, 현재 전략 ${strategyShort(strategy)}`);
  } else {
    strategyValue.className = "strategy__value";
    clear(strategyValue, sk(64, 14));
    strategyButton.setAttribute("aria-label", "라우팅 설정 열기");
  }
  const busy = store.refreshBusy;
  refreshButton.disabled = !store.booted || busy || store.online === false;
  if (busy) {
    refreshButton.classList.add("is-busy");
    refreshButton.setAttribute("aria-busy", "true");
    clear(refreshButton, spinner(), h("span", { class: "btn__label", text: "새로고침 중…" }));
  } else {
    refreshButton.classList.remove("is-busy");
    refreshButton.removeAttribute("aria-busy");
    clear(refreshButton, icon("refresh"), h("span", { class: "btn__label", text: "전체 쿼터 새로고침" }));
  }
  addButton.disabled = !store.booted;
}

function intervalMs() {
  const seconds = store.settings?.usagePollIntervalSec ?? DEFAULT_SETTINGS.usagePollIntervalSec;
  return Math.max(5, Number(seconds) || DEFAULT_SETTINGS.usagePollIntervalSec) * 1000;
}

function schedulePoll(delayMs) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    void pollTick();
  }, delayMs);
}

function pruneStale() {
  const ids = new Set(store.accounts.map((account) => account.id));
  store.staleIds = new Set([...store.staleIds].filter((id) => ids.has(id)));
}

function markOffline() {
  if (store.online !== false) {
    setOnline(false);
  }
}

function markOnline() {
  if (store.online === false) {
    setOnline(true);
  }
}

function applyOverview(overview) {
  store.overview = overview;
  if (!overview.settings) {
    return false;
  }
  const changed = JSON.stringify(overview.settings) !== JSON.stringify(store.settings);
  store.settings = overview.settings;
  if (!store.settingsDirty && store.settingsLoaded && (changed || !store.draft)) {
    store.draft = draftFromSettings(store.settings);
  }
  return changed;
}

async function loadAccounts() {
  const res = await api.getAccounts();
  if (res.ok && Array.isArray(res.data.accounts)) {
    store.accounts = res.data.accounts;
    store.accountsLoaded = true;
    store.accountsError = false;
    if (!store.lastRefreshAt) {
      store.lastRefreshAt = new Date();
    }
    pruneStale();
  } else {
    store.accountsError = true;
    if (res.status === 0) {
      markOffline();
    }
  }
  renderAccounts();
  renderKpis();
  renderHeader();
  updateTabDot();
}

async function reloadLogs() {
  const res = await api.getLogs(POLL_LOG_LIMIT);
  if (res.ok && Array.isArray(res.data.logs)) {
    store.logs = res.data.logs;
    store.logsLoaded = true;
    store.logsError = false;
    store.logsPollError = false;
  } else if (store.logsLoaded) {
    store.logsPollError = true;
    if (res.status === 0) {
      markOffline();
    }
  } else {
    store.logsError = true;
    if (res.status === 0) {
      markOffline();
    }
  }
  renderLogs();
  renderKpis();
}

async function refreshAll() {
  if (store.refreshBusy || !store.booted) {
    return;
  }
  store.refreshBusy = true;
  store.rowBanner = null;
  renderHeader();
  const res = await api.refreshAllAccounts();
  store.refreshBusy = false;
  if (!res.ok || !Array.isArray(res.data.results)) {
    store.globalRefreshFailed = true;
    if (res.status === 0) {
      markOffline();
    }
    renderHeader();
    renderAccounts();
    return;
  }
  const results = res.data.results;
  const failed = results.filter((entry) => !entry.ok);
  for (const entry of results) {
    if (entry.ok) {
      store.staleIds.delete(entry.accountId);
    } else {
      store.staleIds.add(entry.accountId);
    }
  }
  if (Array.isArray(res.data.accounts)) {
    store.accounts = res.data.accounts;
  }
  pruneStale();
  if (failed.length === 0) {
    store.lastRefreshAt = new Date();
    store.globalRefreshFailed = false;
    store.partialBanner = null;
    renderHeader();
    renderKpis();
    renderAccounts();
    showToast("쿼터를 새로 갱신했습니다.", "success");
    return;
  }
  store.globalRefreshFailed = failed.length === results.length;
  if (!store.globalRefreshFailed) {
    store.lastRefreshAt = new Date();
  }
  store.partialBanner = { count: failed.length };
  renderHeader();
  renderKpis();
  renderAccounts();
}

async function afterAccountAdded(alias) {
  setTab("accounts");
  store.highlightAlias = alias;
  await loadAccounts();
  const overview = await api.getOverview();
  if (overview.ok && overview.data.ok) {
    applyOverview(overview.data);
  }
  await reloadLogs();
  renderHeader();
  renderKpis();
  updateTabDot();
}

async function checkPaseo() {
  store.paseo = { state: "loading" };
  renderClients();
  const res = await api.probeAcpRoute();
  if (res.ok && res.data && typeof res.data.policy === "string") {
    store.paseo = { state: res.data.registered === false ? "needs_setup" : "ready" };
  } else if (res.ok && res.data && res.data.registered === false) {
    store.paseo = { state: "needs_setup" };
  } else {
    store.paseo = { state: "error" };
  }
  renderClients();
}

async function pollTick() {
  clearTimeout(pollTimer);
  if (document.hidden) {
    schedulePoll(intervalMs());
    return;
  }
  const [health, overview, accounts, logs] = await Promise.all([api.checkHealth(), api.getOverview(), api.getAccounts(), api.getLogs(POLL_LOG_LIMIT)]);
  const offline = health.status === 0 || !health.ok;
  if (offline) {
    markOffline();
    schedulePoll(OFFLINE_RETRY_MS);
    return;
  }
  markOnline();
  store.lastPollAt = Date.now();
  let settingsChanged = false;
  if (overview.ok && overview.data.ok) {
    settingsChanged = applyOverview(overview.data);
  }
  if (accounts.ok && Array.isArray(accounts.data.accounts)) {
    store.accounts = accounts.data.accounts;
    store.accountsLoaded = true;
    store.accountsError = false;
    pruneStale();
  }
  if (logs.ok && Array.isArray(logs.data.logs)) {
    store.logs = logs.data.logs;
    store.logsLoaded = true;
    store.logsError = false;
    store.logsPollError = false;
  } else if (store.logsLoaded) {
    store.logsPollError = true;
  }
  renderHeader();
  renderKpis();
  renderAccounts();
  renderLogs();
  if (settingsChanged && !store.settingsDirty) {
    renderSettings();
  }
  updateTabDot();
  schedulePoll(intervalMs());
}

async function boot() {
  if (booting) {
    return;
  }
  booting = true;
  store.booted = false;
  renderHeader();
  renderKpis();
  renderAccounts();
  renderLogs();
  renderSettings();
  renderClients();
  const [health, overview, accounts, logs, settings] = await Promise.all([api.checkHealth(), api.getOverview(), api.getAccounts(), api.getLogs(POLL_LOG_LIMIT), api.getSettings()]);
  store.booted = true;
  booting = false;
  setOnline(health.status !== 0 && health.ok);
  if (overview.ok && overview.data.ok) {
    store.overview = overview.data;
    if (overview.data.settings) {
      store.settings = overview.data.settings;
    }
  }
  if (accounts.ok && Array.isArray(accounts.data.accounts)) {
    store.accounts = accounts.data.accounts;
    store.accountsLoaded = true;
    store.accountsError = false;
    store.lastRefreshAt = new Date();
  } else {
    store.accountsError = true;
    if (accounts.status === 0) {
      setOnline(false);
    }
  }
  if (logs.ok && Array.isArray(logs.data.logs)) {
    store.logs = logs.data.logs;
    store.logsLoaded = true;
    store.logsError = false;
    store.logsPollError = false;
  } else {
    store.logsError = true;
    if (logs.status === 0) {
      setOnline(false);
    }
  }
  if (settings.ok && settings.data.settings) {
    store.settings = settings.data.settings;
    store.settingsLoaded = true;
    store.settingsError = false;
    store.draft = draftFromSettings(store.settings);
  } else if (store.settings) {
    store.settingsLoaded = true;
    store.draft = draftFromSettings(store.settings);
  } else {
    store.settingsError = true;
    if (settings.status === 0) {
      setOnline(false);
    }
  }
  renderHeader();
  renderKpis();
  renderAccounts();
  renderLogs();
  renderSettings();
  renderClients();
  updateTabDot();
  actions.checkPaseo();
  schedulePoll(intervalMs());
}

function bindHeader() {
  const addButton = el("add-account-btn");
  addButton.addEventListener("click", () => openAddModal(addButton));
  el("refresh-all-btn").addEventListener("click", () => void refreshAll());
  el("strategy-btn").addEventListener("click", () => setTab("settings"));
  el("loopback-host").textContent = location.host || "127.0.0.1:2466";
}

function bindTabs() {
  const tabs = TAB_ORDER.map((key) => el(`tab-${key}`));
  tabs.forEach((button, index) => {
    button.addEventListener("click", () => setTab(TAB_ORDER[index]));
    button.addEventListener("keydown", (event) => {
      let target = null;
      if (event.key === "ArrowRight") {
        target = (index + 1) % tabs.length;
      } else if (event.key === "ArrowLeft") {
        target = (index - 1 + tabs.length) % tabs.length;
      } else if (event.key === "Home") {
        target = 0;
      } else if (event.key === "End") {
        target = tabs.length - 1;
      }
      if (target !== null) {
        event.preventDefault();
        setTab(TAB_ORDER[target], { focus: true });
      }
    });
  });
  window.addEventListener("hashchange", () => {
    const next = tabFromHash();
    if (next !== store.activeTab) {
      setTab(next, { replaceHash: false });
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() - (store.lastPollAt ?? 0) >= intervalMs()) {
      void pollTick();
    }
  });
}

function init() {
  actions.renderKpis = renderKpis;
  actions.renderAccounts = renderAccounts;
  actions.renderLogs = renderLogs;
  actions.renderSettings = renderSettings;
  actions.renderClients = renderClients;
  actions.updateTabDot = updateTabDot;
  actions.renderHeader = renderHeader;
  actions.updateSettingsUi = () => {};
  actions.setTab = (tab) => setTab(tab);
  actions.reloadAccounts = () => void loadAccounts();
  actions.reloadLogs = () => void reloadLogs();
  actions.reloadSettings = () => void reloadSettings();
  actions.refreshAll = () => void refreshAll();
  actions.resetSettingsDraft = resetSettingsDraft;
  actions.saveSettings = () => void saveSettings();
  actions.afterAccountAdded = (alias) => void afterAccountAdded(alias);
  actions.checkPaseo = () => void checkPaseo();
  actions.markOffline = markOffline;
  actions.applyAccountUpdate = applyAccountUpdate;
  bindHeader();
  bindTabs();
  setTab(tabFromHash(), { replaceHash: true });
  void boot();
}

init();
