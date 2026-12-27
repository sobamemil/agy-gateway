import { h, clear } from "./dom.js";
import { icon } from "./icons.js";
import { showToast } from "./toast.js";
import { t } from "./i18n.js";

function legacyCopy(text) {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export async function copyToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return legacyCopy(text);
    }
  }
  return legacyCopy(text);
}

function paintCopyButton(button, copied, label) {
  button.classList.toggle("is-copied", copied);
  button.setAttribute("aria-label", copied ? t("common.copied") : t("common.copy"));
  clear(button, icon(copied ? "check" : "copy"), h("span", { text: copied ? t("common.copied") : label }));
}

/** Copy button with brief copied state and localized feedback. */
export function copyButton({ label = t("common.copy"), getText, variant = "secondary", className = "" }) {
  const button = h("button", { type: "button", class: `btn btn--${variant} ${className}`.trim(), "aria-label": t("common.copy") });
  paintCopyButton(button, false, label);
  let timer = null;
  button.addEventListener("click", async () => {
    const text = typeof getText === "function" ? getText() : getText;
    const ok = await copyToClipboard(text);
    if (!ok) {
      showToast(t("common.copyFailed"), "error");
      return;
    }
    showToast(t("common.copySuccess"), "success");
    clearTimeout(timer);
    paintCopyButton(button, true, label);
    timer = setTimeout(() => paintCopyButton(button, false, label), 1600);
  });
  return button;
}
