import { h, iconButton, clear } from "./dom.js";
import { t } from "./i18n.js";

let activeDialog = null;
let returnFocusEl = null;
let returnFocusSelector = null;

function isPointOutside(dialog, event) {
  const rect = dialog.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
}

function attachBackdropFallback(dialog) {
  if ("closedBy" in HTMLDialogElement.prototype) {
    dialog.setAttribute("closedby", "any");
    return;
  }
  let pressedOutside = false;
  dialog.addEventListener("pointerdown", (event) => {
    pressedOutside = event.target === dialog && isPointOutside(dialog, event);
  });
  dialog.addEventListener("pointerup", (event) => {
    if (pressedOutside && event.target === dialog && isPointOutside(dialog, event)) {
      dialog.close();
    }
    pressedOutside = false;
  });
}

function restoreFocusAfterClose() {
  if (returnFocusEl && typeof returnFocusEl.focus === "function" && document.contains(returnFocusEl)) {
    returnFocusEl.focus();
  } else if (returnFocusSelector) {
    const replacement = document.querySelector(returnFocusSelector);
    if (replacement && typeof replacement.focus === "function") {
      replacement.focus();
    }
  }
  returnFocusEl = null;
  returnFocusSelector = null;
}

function ensureDialog() {
  if (activeDialog && document.contains(activeDialog)) {
    return activeDialog;
  }
  const dialog = h("dialog", { class: "drawer", id: "inspector-drawer", "aria-labelledby": "drawer-title" });
  attachBackdropFallback(dialog);
  dialog.addEventListener("close", () => {
    dialog.returnValue = "";
    restoreFocusAfterClose();
  });
  document.body.append(dialog);
  activeDialog = dialog;
  return dialog;
}

export function closeDrawer() {
  if (activeDialog && activeDialog.open) {
    activeDialog.close();
  }
}

export function openDrawer({ eyebrow = "", title, subtitle = null, bodyNodes = [], footerNodes = [], trigger = null, restoreFocusSelector: selector = null }) {
  const dialog = ensureDialog();
  returnFocusEl = trigger ?? document.activeElement;
  returnFocusSelector = typeof selector === "string" && selector.length > 0 ? selector : null;
  const closeBtn = iconButton({ name: "x", label: t("common.closeInspector"), onClick: () => closeDrawer() });
  const header = h(
    "header",
    { class: "drawer__header" },
    h(
      "div",
      { class: "drawer__heading" },
      eyebrow ? h("span", { class: "drawer__eyebrow", text: eyebrow }) : null,
      h("h2", { class: "drawer__title", id: "drawer-title", text: title }),
      subtitle ? h("div", { class: "drawer__subtitle", text: subtitle }) : null,
    ),
    closeBtn,
  );
  const body = h("div", { class: "drawer__body" }, bodyNodes);
  const footer = footerNodes.length > 0 ? h("footer", { class: "drawer__footer" }, footerNodes) : null;
  clear(dialog, h("div", { class: "drawer__surface" }, header, body, footer));
  if (!dialog.open) {
    dialog.showModal();
  }
  return dialog;
}

export function drawerKv(label, value, { mono = false, tone = null } = {}) {
  const classes = ["drawer-kv__value"];
  if (mono) classes.push("mono");
  if (tone) classes.push(`is-${tone}`);
  return h("div", { class: "drawer-kv" }, h("dt", { class: "drawer-kv__label", text: label }), h("dd", { class: classes.join(" "), text: value }));
}

export function drawerSection(title, content) {
  return h("section", { class: "drawer-section" }, h("h3", { class: "drawer-section__title", text: title }), content);
}
