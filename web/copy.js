import { h, clear } from "./dom.js";
import { icon } from "./icons.js";
import { showToast } from "./toast.js";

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
  button.setAttribute("aria-label", copied ? "복사됨" : "복사");
  clear(button, icon(copied ? "check" : "copy"), h("span", { text: copied ? "복사됨" : label }));
}

/** Copy button: default `복사`, success `복사됨` for 1600ms, failure toast without button state. */
export function copyButton({ label = "복사", getText, variant = "secondary", className = "" }) {
  const button = h("button", { type: "button", class: `btn btn--${variant} ${className}`.trim(), "aria-label": "복사" });
  paintCopyButton(button, false, label);
  let timer = null;
  button.addEventListener("click", async () => {
    const text = typeof getText === "function" ? getText() : getText;
    const ok = await copyToClipboard(text);
    if (!ok) {
      showToast("복사하지 못했습니다. 텍스트를 직접 선택해 복사하세요.", "error");
      return;
    }
    showToast("클립보드에 복사했습니다.", "success");
    clearTimeout(timer);
    paintCopyButton(button, true, label);
    timer = setTimeout(() => paintCopyButton(button, false, label), 1600);
  });
  return button;
}
