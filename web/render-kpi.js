import { store } from "./state.js";
import { h, clear, sk } from "./dom.js";
import { t } from "./i18n.js";
import { computeAccountsKpi, computeCallsSummaryKpi, computeQuotaKpis, computeSavingsKpi } from "./view-models.js";

function metric(label, valueText) {
  return h("div", { class: "kpi__metric" }, h("span", { class: "kpi__num", text: valueText }), h("span", { class: "kpi__cap", text: label }));
}

function dualNode(h5, weekly, empty) {
  const pctText = (value) => (typeof value === "number" ? `${value}%` : "–");
  return h(
    "div",
    { class: `kpi__dual${empty ? " is-empty" : ""}` },
    metric(t("quota.h5"), pctText(h5)),
    h("span", { class: "kpi__divider", "aria-hidden": "true" }),
    metric(t("quota.weekly"), pctText(weekly)),
  );
}

function dualSkeleton() {
  return h(
    "div",
    { class: "kpi__dual" },
    h("div", { class: "kpi__metric" }, sk(46, 22), sk(28, 11)),
    h("span", { class: "kpi__divider", "aria-hidden": "true" }),
    h("div", { class: "kpi__metric" }, sk(46, 22), sk(28, 11)),
  );
}

function renderAccountsKpi(valueSlot, footSlot) {
  if (!store.accountsLoaded) {
    if (store.accountsError) {
      clear(valueSlot, "–");
      clear(footSlot, "");
      return;
    }
    clear(valueSlot, sk(76, 26));
    clear(footSlot, sk(140, 12));
    return;
  }
  const kpi = computeAccountsKpi(store.overview, store.accounts, store.accountsLoaded);
  const okCount = store.accounts.filter((account) => account.status === "ok").length;
  const paused = store.accounts.filter((account) => account.status === "paused").length;
  const unavailable = store.accounts.filter(
    (account) => account.status === "needs_login" || account.status === "tos_error" || account.status === "disabled",
  ).length;
  clear(valueSlot, kpi.value);
  clear(footSlot, store.accounts.length === 0 ? t("kpi.noAccounts") : t("kpi.accountsFootFull", { ok: okCount, paused, unavailable }));
}

function renderGeminiKpi(valueSlot, footSlot) {
  if (!store.accountsLoaded) {
    if (store.accountsError) {
      clear(valueSlot, dualNode(null, null, true));
    } else {
      clear(valueSlot, dualSkeleton());
    }
    clear(footSlot, "");
    return;
  }
  const { gemini, claude } = computeQuotaKpis(store.accounts);
  if (gemini.mode === "dual") {
    clear(valueSlot, dualNode(gemini.h5, gemini.weekly, false));
    const h5 = typeof gemini.h5 === "number" ? `${gemini.h5}%` : "–";
    const wk = typeof gemini.weekly === "number" ? `${gemini.weekly}%` : "–";
    const claudeNote = claude.mode === "dual" && typeof claude.h5 === "number" ? t("kpi.geminiFoot3p", { pct: `${claude.h5}%` }) : "";
    clear(footSlot, `${t("kpi.geminiFoot", { h5, wk })}${claudeNote}`);
  } else {
    clear(valueSlot, dualNode(null, null, true));
    clear(footSlot, t("kpi.noQuota"));
  }
}

function renderCallsKpi(valueSlot, footSlot) {
  if (!store.logsLoaded && !store.logsError && !store.overview && !store.analytics24h) {
    clear(valueSlot, sk(76, 26));
    clear(footSlot, sk(140, 12));
    return;
  }
  if (!store.logsLoaded && store.logsError && !store.overview && !store.analytics24h) {
    clear(valueSlot, "–");
    clear(footSlot, "");
    return;
  }
  const kpi = computeCallsSummaryKpi(store.logs, store.logsLoaded, store.overview, store.analytics24h);
  clear(valueSlot, kpi.value);
  clear(footSlot, kpi.foot);
}

function renderSavingsKpi(valueSlot, footSlot) {
  if (!store.booted && !store.analytics24h) {
    clear(valueSlot, sk(84, 26));
    clear(footSlot, sk(150, 12));
    return;
  }
  const kpi = computeSavingsKpi(store.analytics24h);
  clear(valueSlot, h("span", { class: kpi.empty ? "kpi__muted-num" : "", text: kpi.value }));
  clear(footSlot, kpi.foot);
}

export function renderKpis() {
  const accountsValue = document.getElementById("kpi-accounts-value");
  const accountsFoot = document.getElementById("kpi-accounts-foot");
  if (!accountsValue || !accountsFoot) {
    return;
  }
  renderAccountsKpi(accountsValue, accountsFoot);
  renderGeminiKpi(document.getElementById("kpi-gemini-value"), document.getElementById("kpi-gemini-foot"));
  renderCallsKpi(document.getElementById("kpi-calls-value"), document.getElementById("kpi-calls-foot"));
  renderSavingsKpi(document.getElementById("kpi-savings-value"), document.getElementById("kpi-savings-foot"));
}
