const STORAGE_KEY = "color-scheme";
const VALID_MODES = new Set(["system", "light", "dark"]);
const listeners = new Set();
let initialized = false;
let mediaQuery = null;

function readStoredMode() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === "light" || raw === "dark" ? raw : "system";
  } catch {
    return "system";
  }
}

function writeStoredMode(mode) {
  try {
    if (mode === "light" || mode === "dark") {
      localStorage.setItem(STORAGE_KEY, mode);
    } else {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Storage may be blocked in restricted browsing contexts.
  }
}

export function getResolvedSystemScheme() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "dark";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function getThemeMode() {
  return readStoredMode();
}

export function getEffectiveScheme(mode = readStoredMode()) {
  return mode === "light" || mode === "dark" ? mode : getResolvedSystemScheme();
}

export function applyThemeMeta(mode) {
  if (typeof document === "undefined") {
    return;
  }
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (!meta) {
    return;
  }
  const content = mode === "light" || mode === "dark" ? mode : "light dark";
  if (meta.getAttribute("content") !== content) {
    meta.setAttribute("content", content);
  }
}

function notify() {
  const mode = readStoredMode();
  const resolved = getEffectiveScheme(mode);
  for (const listener of listeners) {
    listener({ mode, resolved });
  }
}

export function setThemeMode(mode) {
  const next = VALID_MODES.has(mode) ? mode : "system";
  writeStoredMode(next);
  applyThemeMeta(next);
  notify();
  return next;
}

export function onThemeChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function initTheme() {
  if (initialized) {
    return;
  }
  initialized = true;
  applyThemeMeta(readStoredMode());
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key === STORAGE_KEY || event.key === null) {
        applyThemeMeta(readStoredMode());
        notify();
      }
    });
    if (typeof window.matchMedia === "function") {
      mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      mediaQuery.addEventListener("change", () => {
        if (readStoredMode() === "system") {
          notify();
        }
      });
    }
  }
}
