import { h, iconButton } from "./dom.js";
import { t } from "./i18n.js";

const FOCUSABLE = 'button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])';

/** Modal shell: overlay, dialog/form, focus trap, Escape routing, body scroll lock, focus restore. */
export function createModalLayer({ labelledBy, widthClass = "", tag = "div", onSubmit = null, returnFocus = null } = {}) {
  const overlay = h("div", { class: "modal-overlay" });
  const dialog = h(tag, { class: `modal ${widthClass}`.trim(), role: "dialog", "aria-modal": "true", "aria-labelledby": labelledBy, tabindex: "-1" });
  if (tag === "form" && onSubmit) {
    dialog.addEventListener("submit", (event) => {
      event.preventDefault();
      onSubmit();
    });
  }
  overlay.append(dialog);
  const previous = returnFocus ?? document.activeElement;
  let escapeHandler = null;

  const focusables = () =>
    [...dialog.querySelectorAll(FOCUSABLE)].filter((node) => !node.disabled && node.getAttribute("aria-hidden") !== "true" && node.offsetParent !== null);

  const onKeyDown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (escapeHandler) {
        escapeHandler();
      }
      return;
    }
    if (event.key !== "Tab") {
      return;
    }
    const items = focusables();
    if (items.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  document.addEventListener("keydown", onKeyDown, true);
  document.body.classList.add("modal-open");
  const root = document.getElementById("modal-root");
  root.append(overlay);

  return {
    overlay,
    dialog,
    setEscape(handler) {
      escapeHandler = handler;
    },
    destroy() {
      document.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
      if (!document.querySelector(".modal-overlay")) {
        document.body.classList.remove("modal-open");
      }
      if (previous && typeof previous.focus === "function" && document.contains(previous)) {
        previous.focus();
      }
    },
  };
}

export function progressSegments(done, current, error = false) {
  const list = [];
  for (let index = 0; index < 3; index += 1) {
    if (index < done) {
      list.push("is-done");
    } else if (index === current) {
      list.push(error ? "is-error" : "is-current");
    } else {
      list.push("is-upcoming");
    }
  }
  return list;
}

export function buildModalHeader({ eyebrow, titleId, title, onClose, segments = null }) {
  const closeButton = iconButton({ name: "x", label: t("common.close"), onClick: () => onClose() });
  const top = h("div", { class: "modal__top" }, h("span", { class: "modal__eyebrow", text: eyebrow }), closeButton);
  const children = [top, h("h2", { class: "modal__title", id: titleId, text: title })];
  if (segments) {
    children.push(h("div", { class: "modal__progress", "aria-hidden": "true" }, segments.map((cls) => h("span", { class: `modal__seg ${cls}` }))));
  }
  return { header: h("div", { class: "modal__header" }, children), closeButton };
}
