import { h, clear, sk, buildBanner } from "./dom.js";
import { icon, spinner } from "./icons.js";
import { showToast } from "./toast.js";
import { store, actions, DEFAULT_SETTINGS } from "./state.js";
import * as api from "./api.js";
import { strategyShort, isStrategyMono } from "./format.js";
import { initTheme, onThemeChange } from "./theme.js";
import { initLocale, onLocaleChange, t } from "./i18n.js";
import { applyStaticChromeTranslations } from "./i18n-dom.js";
import { renderKpis } from "./render-kpi.js";
import { renderAccounts } from "./render-accounts.js";
import { renderReports } from "./render-reports.js";
import { renderLogs } from "./render-logs.js";
import { renderSettings, draftFromSettings } from "./render-settings.js";
import { reloadSettings, resetSettingsDraft, saveSettings } from "./settings-actions.js";
import { renderClients } from "./render-clients.js";
import { openAddModal } from "./modal-add.js";
import { applyAccountUpdate } from "./accounts-actions.js";

const TAB_ORDER = ["accounts", "reports", "logs", "clients", "settings"];
const TAB_HASH = { accounts: "#accounts", reports: "#reports", logs: "#logs", clients: "#clients", settings: "#settings" };
const ACP_REASON_KEYS = new Map([
  ["no_accounts", "acp.no_accounts"],
  ["no_eligible_accounts", "acp.no_eligible_accounts"],
  ["all_exhausted", "acp.all_exhausted"],
  ["all_cooling_down", "acp.all_cooling_down"],
  ["all_at_capacity", "acp.all_at_capacity"],
]);
const POLL_LOG_LIMIT = 500;
const OFFLINE_RETRY_MS = 10_000;
let pollTimer = null;
let booting = false;
let reportRequestSeq = 0;

const el = (id) => document.getElementById(id);
const tabFromHash = () => {
  const raw = location.hash.replace(/^#/, "");
  return TAB_ORDER.includes(raw) ? raw : "accounts";
};

function trackAuthBatch(responses) {
  const list = responses.filter(Boolean);
  if (list.some((r) => typeof r.status === "number" && r.status > 0)) {
    store.authRequired = list.some((r) => r.status === 401);
    store.accessForbidden = list.some((r) => r.status === 403);
  }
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
    if (selected && focus) button.focus();
  }
  if (replaceHash && location.hash !== TAB_HASH[next]) history.replaceState(null, "", TAB_HASH[next]);
  if (next === "accounts") renderAccounts();
  else if (next === "reports") {
    const mismatch = !store.analyticsReport || store.analyticsReport.range !== store.analyticsRange;
    if (mismatch && !store.analyticsLoading && !store.analyticsError) void loadAnalyticsReport(store.analyticsRange);
    renderReports();
  } else if (next === "logs") renderLogs();
  else if (next === "clients") renderClients();
  else if (next === "settings") renderSettings();
}

function updateTabDot() {
  const dot = el("tab-settings-dot");
  if (dot) dot.hidden = !store.settingsDirty;
  const count = el("tab-accounts-count");
  if (count) count.textContent = store.accountsLoaded ? String(store.accounts.length) : "";
}

function renderGlobalBanner() {
  const slot = el("global-banner");
  if (!slot) return;
  if (store.globalError) {
    clear(slot, buildBanner({ kind: "error", text: t("common.offlineBanner"), actionLabel: t("common.reconnect"), onAction: () => void boot() }));
  } else {
    clear(slot);
  }
}

function updateLoopbackLabel() {
  const online = store.online;
  const loopback = el("loopback");
  if (loopback) loopback.dataset.state = online === null ? "pending" : online ? "connected" : "disconnected";
  const label = el("loopback-label");
  if (label) label.textContent = online === null ? t("chrome.checking") : online ? t("chrome.connected") : t("chrome.disconnected");
}

function setOnline(online) {
  store.online = online;
  store.globalError = online === false;
  updateLoopbackLabel();
  renderGlobalBanner();
  renderHeader();
}

function renderHeader() {
  const refreshButton = el("refresh-all-btn");
  const addButton = el("add-account-btn");
  const addLead = el("add-account-lead");
  if (addLead && addLead.childElementCount === 0) addLead.append(icon("plus", 14));
  const strategyButton = el("strategy-btn");
  const strategyValue = el("strategy-value");
  const strategy = store.settings?.strategy ?? store.overview?.settings?.strategy ?? null;
  if (strategy) {
    strategyValue.className = `strategy__value${isStrategyMono(strategy) ? " is-mono" : ""}`;
    strategyValue.textContent = strategyShort(strategy);
    strategyButton.setAttribute("aria-label", t("chrome.openSettingsWithStrategy", { strategy: strategyShort(strategy) }));
  } else {
    strategyValue.className = "strategy__value";
    clear(strategyValue, sk(64, 14));
    strategyButton.setAttribute("aria-label", t("chrome.openSettings"));
  }
  const busy = store.refreshBusy;
  refreshButton.disabled = !store.booted || busy || store.online === false;
  if (busy) {
    refreshButton.classList.add("is-busy");
    refreshButton.setAttribute("aria-busy", "true");
    clear(refreshButton, spinner(), h("span", { class: "btn__label", text: t("chrome.refreshing") }));
  } else {
    refreshButton.classList.remove("is-busy");
    refreshButton.removeAttribute("aria-busy");
    clear(refreshButton, icon("refresh"), h("span", { class: "btn__label", text: t("chrome.refreshAll") }));
  }
  addButton.disabled = !store.booted;
}

const intervalMs = () => Math.max(5, Number(store.settings?.usagePollIntervalSec) || DEFAULT_SETTINGS.usagePollIntervalSec) * 1000;
const schedulePoll = (delayMs) => { clearTimeout(pollTimer); pollTimer = setTimeout(() => void pollTick(), delayMs); };
const pruneStale = () => { const ids = new Set(store.accounts.map((a) => a.id)); store.staleIds = new Set([...store.staleIds].filter((id) => ids.has(id))); };
const markOffline = () => { if (store.online !== false) setOnline(false); };
const markOnline = () => { if (store.online === false) setOnline(true); };

function applyOverview(overview) {
  store.overview = overview;
  if (!overview.settings) return false;
  const changed = JSON.stringify(overview.settings) !== JSON.stringify(store.settings);
  store.settings = overview.settings;
  if (!store.settingsDirty && store.settingsLoaded && (changed || !store.draft)) store.draft = draftFromSettings(store.settings);
  return changed;
}

async function loadAnalyticsReport(range = store.analyticsRange) {
  const seq = ++reportRequestSeq;
  store.analyticsRange = range;
  store.analyticsLoading = true;
  store.analyticsError = false;
  store.analyticsReport = null;
  renderReports();
  const res = await api.getAnalytics(range);
  trackAuthBatch([res]);
  if (seq !== reportRequestSeq || range !== store.analyticsRange) return;
  store.analyticsLoading = false;
  if (res.ok && res.data && res.data.summary && res.data.range === range) {
    store.analyticsReport = res.data;
    store.analyticsError = false;
    if (range === "24h") store.analytics24h = res.data;
  } else {
    store.analyticsReport = null;
    store.analyticsError = true;
    if (res.status === 0) markOffline();
  }
  renderReports();
  renderKpis();
  renderAccounts();
  if (store.activeTab === "clients") renderClients();
}

function formatProbeError(res) {
  if (res.timedOut) return t("common.timeout");
  if (res.status === 401) return t("common.http401");
  if (res.status === 403) return t("common.http403");
  return t("common.httpFail", { status: res.status || t("common.connectFailed") });
}

function describeAcpProbe(r) {
  if (!r.ok) return { ok: false, text: formatProbeError(r) };
  if (r.data?.ok === true && typeof r.data?.policy === "string") {
    return { ok: true, text: t("acp.probeOk", { strategy: strategyShort(r.data.policy) }) };
  }
  const reason = typeof r.data?.reason === "string" ? r.data.reason : "";
  const reasonKey = ACP_REASON_KEYS.get(reason) ?? "acp.unroutable";
  return { ok: false, text: t(reasonKey) };
}

async function measureCheck(label, fn, describe) {
  const start = performance.now();
  try {
    const res = await fn();
    const latencyMs = Math.max(1, Math.round(performance.now() - start));
    const detail = describe(res);
    return { label, ok: Boolean(detail.ok), detail: detail.text, latencyMs, status: res.status };
  } catch {
    return { label, ok: false, detail: t("common.unknownError"), latencyMs: Math.max(1, Math.round(performance.now() - start)), status: 0 };
  }
}

async function runApiConnectionTest() {
  if (store.apiTest?.state === "running") return;
  store.apiTest = { state: "running", ranAt: null, checks: [] };
  renderClients();
  try {
    const checks = await Promise.all([
      measureCheck("GET /health", () => api.checkHealth(), (r) => ({
        ok: r.ok && r.data?.status === "ok",
        text: r.ok ? t("acp.healthOk", { version: r.data?.version ?? "?" }) : formatProbeError(r),
      })),
      measureCheck("GET /v1/models", () => api.getModels(), (r) => {
        const count = Array.isArray(r.data?.data) ? r.data.data.length : 0;
        if (r.ok && Array.isArray(r.data?.data)) store.models = r.data.data;
        return { ok: r.ok && count > 0, text: r.ok ? t("acp.modelsOk", { count }) : formatProbeError(r) };
      }),
      measureCheck(t("acp.probeLabel"), () => api.probeAcpRoute(), describeAcpProbe),
    ]);
    trackAuthBatch(checks.slice(1).map((c) => ({ status: c.status, ok: c.status >= 200 && c.status < 300 })));
    store.apiTest = { state: "done", ranAt: new Date(), checks };
    const allOk = checks.every((item) => item.ok === true);
    showToast(allOk ? t("acp.testAllOk") : t("acp.testSomeFail"), allOk ? "success" : "error");
  } finally {
    if (store.apiTest?.state === "running") {
      store.apiTest = { state: "done", ranAt: new Date(), checks: [] };
    }
    renderClients();
  }
}

async function loadAccounts() {
  const res = await api.getAccounts();
  trackAuthBatch([res]);
  if (res.ok && Array.isArray(res.data.accounts)) {
    store.accounts = res.data.accounts;
    store.accountsLoaded = true;
    store.accountsError = false;
    if (!store.lastRefreshAt) store.lastRefreshAt = new Date();
    pruneStale();
  } else {
    store.accountsError = true;
    if (res.status === 0) markOffline();
  }
  renderAccounts(); renderKpis(); renderHeader(); updateTabDot();
}

async function reloadLogs() {
  const res = await api.getLogs(POLL_LOG_LIMIT);
  trackAuthBatch([res]);
  if (res.ok && Array.isArray(res.data.logs)) {
    store.logs = res.data.logs; store.logsLoaded = true; store.logsError = false; store.logsPollError = false;
  } else if (store.logsLoaded) {
    store.logsPollError = true; if (res.status === 0) markOffline();
  } else {
    store.logsError = true; if (res.status === 0) markOffline();
  }
  renderLogs(); renderKpis();
}

async function refreshAll() {
  if (store.refreshBusy || !store.booted) return;
  store.refreshBusy = true; store.rowBanner = null; renderHeader();
  const res = await api.refreshAllAccounts();
  trackAuthBatch([res]);
  store.refreshBusy = false;
  if (!res.ok || !Array.isArray(res.data.results)) {
    store.globalRefreshFailed = true;
    if (res.status === 0) markOffline();
    renderHeader(); renderAccounts();
    return;
  }
  const results = res.data.results;
  const failed = results.filter((entry) => !entry.ok);
  for (const entry of results) {
    if (entry.ok) store.staleIds.delete(entry.accountId);
    else store.staleIds.add(entry.accountId);
  }
  if (Array.isArray(res.data.accounts)) store.accounts = res.data.accounts;
  pruneStale();
  if (failed.length === 0) {
    store.lastRefreshAt = new Date(); store.globalRefreshFailed = false; store.partialBanner = null;
    renderHeader(); renderKpis(); renderAccounts();
    showToast(t("account.allRefreshed"), "success");
    return;
  }
  store.globalRefreshFailed = failed.length === results.length;
  if (!store.globalRefreshFailed) store.lastRefreshAt = new Date();
  store.partialBanner = { count: failed.length };
  renderHeader(); renderKpis(); renderAccounts();
}

async function afterAccountAdded(alias) {
  setTab("accounts");
  store.highlightAlias = alias;
  await loadAccounts();
  const overview = await api.getOverview();
  trackAuthBatch([overview]);
  if (overview.ok && overview.data.ok) applyOverview(overview.data);
  await Promise.all([reloadLogs(), loadAnalyticsReport(store.analyticsRange)]);
  renderHeader(); renderKpis(); updateTabDot();
}

async function checkPaseo() {
  store.paseo = { state: "loading" };
  renderClients();
  const res = await api.probeAcpRoute();
  trackAuthBatch([res]);
  if (res.status === 401) {
    store.paseo = { state: "auth_required" };
  } else if (res.status === 403) {
    store.paseo = { state: "forbidden" };
  } else if (res.ok && res.data?.ok === true) {
    store.paseo = { state: "ready" };
  } else if (res.ok && res.data?.ok === false && res.data?.reason === "no_accounts") {
    store.paseo = { state: "no_accounts" };
  } else if (res.ok && res.data?.ok === false) {
    store.paseo = { state: "busy", reason: typeof res.data?.reason === "string" ? res.data.reason : "" };
  } else {
    store.paseo = { state: "error" };
  }
  renderClients();
}

async function pollTick() {
  clearTimeout(pollTimer);
  if (document.hidden) { schedulePoll(intervalMs()); return; }
  const [health, overview, accounts, logs, analytics] = await Promise.all([
    api.checkHealth(), api.getOverview(), api.getAccounts(), api.getLogs(POLL_LOG_LIMIT), api.getAnalytics("24h"),
  ]);
  trackAuthBatch([overview, accounts, analytics]);
  if (health.status === 0 || !health.ok) { markOffline(); schedulePoll(OFFLINE_RETRY_MS); return; }
  markOnline();
  store.lastPollAt = Date.now();
  const settingsChanged = overview.ok && overview.data.ok ? applyOverview(overview.data) : false;
  if (accounts.ok && Array.isArray(accounts.data.accounts)) {
    store.accounts = accounts.data.accounts; store.accountsLoaded = true; store.accountsError = false; pruneStale();
  }
  if (logs.ok && Array.isArray(logs.data.logs)) {
    store.logs = logs.data.logs; store.logsLoaded = true; store.logsError = false; store.logsPollError = false;
  } else if (store.logsLoaded) store.logsPollError = true;
  if (analytics.ok && analytics.data?.summary) {
    store.analytics24h = analytics.data;
    if (store.analyticsRange === "24h" && !store.analyticsLoading) {
      store.analyticsReport = analytics.data;
      store.analyticsError = false;
    }
  }
  renderHeader(); renderKpis(); renderAccounts(); renderLogs();
  if (store.activeTab === "reports") renderReports();
  if (store.activeTab === "clients") renderClients();
  if (settingsChanged && !store.settingsDirty) renderSettings();
  updateTabDot();
  schedulePoll(intervalMs());
}

async function boot() {
  if (booting) return;
  booting = true; store.booted = false;
  renderHeader(); renderKpis(); renderAccounts(); renderReports(); renderLogs(); renderSettings(); renderClients();
  const [health, overview, accounts, logs, settings, analytics24h, models] = await Promise.all([
    api.checkHealth(), api.getOverview(), api.getAccounts(), api.getLogs(POLL_LOG_LIMIT), api.getSettings(), api.getAnalytics("24h"), api.getModels(),
  ]);
  trackAuthBatch([overview, accounts, analytics24h, models]);
  store.booted = true; booting = false;
  setOnline(health.status !== 0 && health.ok);
  if (overview.ok && overview.data.ok) {
    store.overview = overview.data;
    if (overview.data.settings) store.settings = overview.data.settings;
  }
  if (accounts.ok && Array.isArray(accounts.data.accounts)) {
    store.accounts = accounts.data.accounts; store.accountsLoaded = true; store.accountsError = false; store.lastRefreshAt = new Date();
  } else { store.accountsError = true; if (accounts.status === 0) setOnline(false); }
  if (logs.ok && Array.isArray(logs.data.logs)) {
    store.logs = logs.data.logs; store.logsLoaded = true; store.logsError = false; store.logsPollError = false;
  } else { store.logsError = true; if (logs.status === 0) setOnline(false); }
  if (settings.ok && settings.data.settings) {
    store.settings = settings.data.settings; store.settingsLoaded = true; store.settingsError = false; store.draft = draftFromSettings(store.settings);
  } else if (store.settings) {
    store.settingsLoaded = true; store.draft = draftFromSettings(store.settings);
  } else { store.settingsError = true; if (settings.status === 0) setOnline(false); }
  if (analytics24h.ok && analytics24h.data?.summary) {
    store.analytics24h = analytics24h.data;
    if (store.analyticsRange === "24h" && !store.analyticsLoading && reportRequestSeq === 0) {
      store.analyticsReport = analytics24h.data;
      store.analyticsError = false;
    }
  } else if (store.analyticsRange === "24h" && !store.analyticsLoading && reportRequestSeq === 0) {
    store.analyticsError = true;
  }
  if (models.ok && Array.isArray(models.data?.data)) store.models = models.data.data;
  renderHeader(); renderKpis(); renderAccounts(); renderReports(); renderLogs(); renderSettings(); renderClients(); updateTabDot();
  if (store.analyticsRange !== "24h" && !store.analyticsReport && !store.analyticsLoading) {
    void loadAnalyticsReport(store.analyticsRange);
  }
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
      if (event.key === "ArrowRight") target = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft") target = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") target = 0;
      else if (event.key === "End") target = tabs.length - 1;
      if (target !== null) { event.preventDefault(); setTab(TAB_ORDER[target], { focus: true }); }
    });
  });
  window.addEventListener("hashchange", () => {
    const next = tabFromHash();
    if (next !== store.activeTab) setTab(next, { replaceHash: false });
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() - (store.lastPollAt ?? 0) >= intervalMs()) void pollTick();
  });
}

function rerenderActivePanel() {
  if (store.activeTab === "accounts") renderAccounts();
  else if (store.activeTab === "reports") renderReports();
  else if (store.activeTab === "logs") renderLogs();
  else if (store.activeTab === "clients") renderClients();
  else if (store.activeTab === "settings") renderSettings();
}

function init() {
  initTheme();
  initLocale();
  applyStaticChromeTranslations();
  onThemeChange(() => { if (store.activeTab === "settings") renderSettings(); });
  onLocaleChange(() => {
    applyStaticChromeTranslations();
    updateLoopbackLabel();
    renderGlobalBanner();
    renderHeader();
    renderKpis();
    rerenderActivePanel();
  });
  actions.renderKpis = renderKpis;
  actions.renderAccounts = renderAccounts;
  actions.renderReports = renderReports;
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
  actions.loadAnalyticsReport = (range) => void loadAnalyticsReport(range);
  actions.runApiConnectionTest = () => void runApiConnectionTest();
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
