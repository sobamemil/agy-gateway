import { applyDocumentLang, t } from "./i18n.js";

function setText(selector, text) {
  const node = document.querySelector(selector);
  if (node) {
    node.textContent = text;
  }
}

function setAttr(selector, attr, value) {
  const node = document.querySelector(selector);
  if (node) {
    node.setAttribute(attr, value);
  }
}

function setTabLabel(id, label) {
  const button = document.getElementById(id);
  if (!button) {
    return;
  }
  const first = button.firstChild;
  if (first && first.nodeType === 3) {
    first.nodeValue = `${label} `;
  } else {
    button.textContent = label;
  }
}

export function applyStaticChromeTranslations() {
  applyDocumentLang();
  setText('a.sr-only[href="#main"]', t("chrome.skipToMain"));
  setText("header.site-header h1.sr-only", t("chrome.appTitle"));
  setAttr("a.brand", "aria-label", t("chrome.homeAria"));
  setText(".strategy__prefix", t("chrome.strategyPrefix"));
  setText("#refresh-all-label", t("chrome.refreshAll"));
  setAttr("#add-account-btn", "aria-label", t("chrome.addAccount"));
  setText("#add-account-btn .btn__label", t("chrome.addAccount"));

  setAttr("#kpi-strip", "aria-label", t("chrome.kpiAria"));
  const kpiLabels = document.querySelectorAll("#kpi-strip .kpi__label");
  const kpiKeys = ["chrome.kpiAccounts", "chrome.kpiGemini", "chrome.kpiCalls", "chrome.kpiSavings"];
  kpiLabels.forEach((node, index) => {
    if (kpiKeys[index]) {
      node.textContent = t(kpiKeys[index]);
    }
  });

  setAttr("nav.tabs", "aria-label", t("chrome.tabsAria"));
  setTabLabel("tab-accounts", t("chrome.tabAccounts"));
  setText("#tab-reports", t("chrome.tabReports"));
  setText("#tab-logs", t("chrome.tabLogs"));
  setText("#tab-clients", t("chrome.tabClients"));
  setTabLabel("tab-settings", t("chrome.tabSettings"));

  setText("#panel-accounts > h2.sr-only", t("chrome.tabAccounts"));
  setText("#panel-reports > h2.sr-only", t("chrome.tabReports"));
  setText("#panel-logs > h2.sr-only", t("chrome.tabLogs"));
  setText("#panel-clients > h2.sr-only", t("chrome.tabClients"));
  setText("#panel-settings > h2.sr-only", t("chrome.tabSettings"));
}
