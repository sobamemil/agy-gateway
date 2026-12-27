import { store } from "./state.js";
import { h, clear, sk } from "./dom.js";
import { computeAccountsKpi, computeCallsKpi, computeQuotaKpis } from "./view-models.js";

function metric(label, valueText) {
  return h("div", { class: "kpi__metric" }, h("span", { class: "kpi__num", text: valueText }), h("span", { class: "kpi__cap", text: label }));
}

function dualNode(h5, weekly, empty) {
  const pctText = (value) => (typeof value === "number" ? `${value}%` : "–");
  return h(
    "div",
    { class: `kpi__dual${empty ? " is-empty" : ""}` },
    metric("5시간", pctText(h5)),
    h("span", { class: "kpi__divider", "aria-hidden": "true" }),
    metric("주간", pctText(weekly)),
  );
}

function dualSkeleton() {
  return h(
    "div",
    { class: "kpi__dual" },
    h("div", { class: "kpi__metric" }, sk(48, 24), sk(30, 11)),
    h("span", { class: "kpi__divider", "aria-hidden": "true" }),
    h("div", { class: "kpi__metric" }, sk(48, 24), sk(30, 11)),
  );
}

function renderAccountsKpi(valueSlot, footSlot) {
  if (!store.accountsLoaded) {
    if (store.accountsError) {
      clear(valueSlot, "–");
      clear(footSlot, "");
      return;
    }
    clear(valueSlot, sk(88, 26));
    clear(footSlot, sk(150, 12));
    return;
  }
  const kpi = computeAccountsKpi(store.overview, store.accounts, store.accountsLoaded);
  clear(valueSlot, kpi.value);
  clear(footSlot, kpi.foot);
}

function renderQuotaKpis(geminiValue, geminiFoot, claudeValue, claudeFoot) {
  if (!store.accountsLoaded) {
    if (store.accountsError) {
      clear(geminiValue, dualNode(null, null, true));
      clear(claudeValue, dualNode(null, null, true));
    } else {
      clear(geminiValue, dualSkeleton());
      clear(claudeValue, dualSkeleton());
    }
    clear(geminiFoot, "");
    clear(claudeFoot, "");
    return;
  }
  const { gemini, claude } = computeQuotaKpis(store.accounts);
  if (gemini.mode === "dual") {
    clear(geminiValue, dualNode(gemini.h5, gemini.weekly, false));
  } else {
    clear(geminiValue, dualNode(null, null, true));
  }
  clear(geminiFoot, "");
  if (claude.mode === "unsupported") {
    clear(claudeValue, h("span", { class: "kpi__unsupported", text: "미지원" }));
    clear(claudeFoot, "Claude 3P 사용 안 함");
  } else if (claude.mode === "dual") {
    clear(claudeValue, dualNode(claude.h5, claude.weekly, false));
    clear(claudeFoot, "");
  } else {
    clear(claudeValue, dualNode(null, null, true));
    clear(claudeFoot, "");
  }
}

function renderCallsKpi(valueSlot, footSlot) {
  if (!store.logsLoaded && !store.logsError && !store.overview) {
    clear(valueSlot, sk(88, 26));
    clear(footSlot, sk(150, 12));
    return;
  }
  if (!store.logsLoaded && store.logsError && !store.overview) {
    clear(valueSlot, "–");
    clear(footSlot, "");
    return;
  }
  const kpi = computeCallsKpi(store.logs, store.logsLoaded, store.overview);
  clear(valueSlot, kpi.value);
  clear(footSlot, kpi.foot);
}

export function renderKpis() {
  const accountsValue = document.getElementById("kpi-accounts-value");
  const accountsFoot = document.getElementById("kpi-accounts-foot");
  if (!accountsValue || !accountsFoot) {
    return;
  }
  renderAccountsKpi(accountsValue, accountsFoot);
  renderQuotaKpis(
    document.getElementById("kpi-gemini-value"),
    document.getElementById("kpi-gemini-foot"),
    document.getElementById("kpi-claude-value"),
    document.getElementById("kpi-claude-foot"),
  );
  renderCallsKpi(document.getElementById("kpi-calls-value"), document.getElementById("kpi-calls-foot"));
}
