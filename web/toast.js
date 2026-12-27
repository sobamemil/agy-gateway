import { icon } from "./icons.js";
import { h } from "./dom.js";

let timer = null;
let current = null;

function removeCurrent() {
  if (current !== null) {
    current.remove();
    current = null;
  }
}

/** Single-instance toast. Success 2400ms, error 4000ms. */
export function showToast(message, kind = "success") {
  const root = document.getElementById("toast-root");
  if (!root) {
    return;
  }
  clearTimeout(timer);
  removeCurrent();
  const isError = kind === "error";
  const toast = h(
    "div",
    { class: `toast toast--${isError ? "error" : "success"}`, role: isError ? "alert" : "status", "aria-live": isError ? "assertive" : "polite" },
    icon(isError ? "alert" : "check"),
    h("span", { text: message }),
  );
  toast.querySelector(".icon").classList.add("toast__icon");
  root.replaceChildren(toast);
  current = toast;
  timer = setTimeout(removeCurrent, isError ? 4000 : 2400);
}
