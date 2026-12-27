import { EN } from "./i18n-en.js";
import { KO } from "./i18n-ko.js";

export const STORAGE_KEY = "agy-gateway-lang";
const VALID_LOCALES = new Set(["en", "ko"]);
const DICTS = new Map([
  ["en", EN],
  ["ko", KO],
]);
const listeners = new Set();
let initialized = false;

function normalizeLocale(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const value = raw.trim().toLowerCase();
  return VALID_LOCALES.has(value) ? value : null;
}

function readQueryLocale() {
  if (typeof location === "undefined" || typeof location.search !== "string") {
    return null;
  }
  try {
    const params = new URLSearchParams(location.search);
    return normalizeLocale(params.get("lang"));
  } catch {
    return null;
  }
}

function readStoredLocale() {
  if (typeof localStorage === "undefined") {
    return null;
  }
  try {
    return normalizeLocale(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function detectBrowserLocale() {
  if (typeof navigator === "undefined" || navigator === null) {
    return "en";
  }
  const primary = typeof navigator.language === "string" && navigator.language.trim()
    ? navigator.language
    : Array.isArray(navigator.languages) && typeof navigator.languages[0] === "string"
      ? navigator.languages[0]
      : "";
  return primary.trim().toLowerCase().startsWith("ko") ? "ko" : "en";
}

function resolveLocale() {
  return readQueryLocale() ?? readStoredLocale() ?? detectBrowserLocale();
}

let activeLocale = resolveLocale();

function writeStoredLocale(locale) {
  if (typeof localStorage === "undefined") {
    return;
  }
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Storage may be blocked in restricted browsing contexts. Keep activeLocale in memory.
  }
}

export function hasQueryLocaleOverride() {
  return readQueryLocale() !== null;
}

export function applyDocumentLang(locale = activeLocale) {
  if (typeof document === "undefined" || !document.documentElement) {
    return;
  }
  const next = normalizeLocale(locale) ?? activeLocale;
  if (document.documentElement.lang !== next) {
    document.documentElement.lang = next;
  }
}

function notify() {
  for (const listener of listeners) {
    listener(activeLocale);
  }
}

export function getLocale() {
  return activeLocale;
}

export function setLocale(locale, { persist = true } = {}) {
  const next = normalizeLocale(locale) ?? "en";
  const changed = next !== activeLocale;
  activeLocale = next;
  applyDocumentLang(next);
  if (persist) {
    writeStoredLocale(next);
  }
  if (changed) {
    notify();
  }
  return next;
}

export function onLocaleChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function t(key, params = null) {
  const dict = DICTS.get(activeLocale) ?? EN;
  let template = Object.prototype.hasOwnProperty.call(dict, key)
    ? dict[key]
    : Object.prototype.hasOwnProperty.call(EN, key)
      ? EN[key]
      : key;
  if (params && typeof params === "object") {
    template = template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_match, name) => {
      if (Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null) {
        return String(params[name]);
      }
      return `{${name}}`;
    });
  }
  return template;
}

export function initLocale() {
  activeLocale = resolveLocale();
  applyDocumentLang(activeLocale);
  if (initialized) {
    return activeLocale;
  }
  initialized = true;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", (event) => {
      if (hasQueryLocaleOverride()) {
        return;
      }
      if (event.key === STORAGE_KEY) {
        const next = normalizeLocale(event.newValue) ?? detectBrowserLocale();
        if (next !== activeLocale) {
          activeLocale = next;
          applyDocumentLang(next);
          notify();
        }
      } else if (event.key === null) {
        const next = resolveLocale();
        if (next !== activeLocale) {
          activeLocale = next;
          applyDocumentLang(next);
          notify();
        }
      }
    });
  }
  return activeLocale;
}
