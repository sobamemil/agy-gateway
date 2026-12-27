import { h } from "./dom.js";
import { icon } from "./icons.js";
import { getLocale, hasQueryLocaleOverride, setLocale, t } from "./i18n.js";
import { getResolvedSystemScheme, getThemeMode, setThemeMode } from "./theme.js";

const LANGUAGE_OPTIONS = [
  { key: "en", label: "English" },
  { key: "ko", label: "한국어" },
];

function clearQueryLocaleParam() {
  if (!hasQueryLocaleOverride()) {
    return;
  }
  if (typeof location === "undefined" || typeof history === "undefined" || typeof history.replaceState !== "function") {
    return;
  }
  try {
    const url = new URL(location.href);
    url.searchParams.delete("lang");
    const next = `${url.pathname}${url.search}${url.hash}`;
    history.replaceState(null, "", next);
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
}

function buildThemeControl(onThemeUpdated) {
  const currentMode = getThemeMode();
  const sysSchemeKey = getResolvedSystemScheme() === "dark" ? "prefs.themeDark" : "prefs.themeLight";
  const options = [
    { key: "system", label: t("prefs.themeSystem", { scheme: t(sysSchemeKey) }), iconName: "monitor" },
    { key: "light", label: t("prefs.themeLight"), iconName: "sun" },
    { key: "dark", label: t("prefs.themeDark"), iconName: "moon" },
  ];
  const control = h("div", { class: "segmented theme-segmented", role: "group", "aria-label": t("prefs.themeAria") });
  for (const opt of options) {
    control.append(
      h(
        "button",
        {
          type: "button",
          class: "segmented__btn theme-btn",
          "aria-pressed": currentMode === opt.key ? "true" : "false",
          dataset: { themeOption: opt.key },
          onClick: () => {
            setThemeMode(opt.key);
            if (typeof onThemeUpdated === "function") {
              onThemeUpdated();
            }
          },
        },
        icon(opt.iconName, 14),
        h("span", { text: opt.label }),
      ),
    );
  }
  return h(
    "div",
    { class: "settings-pref-item" },
    h("div", {}, h("div", { class: "settings-row__label", text: t("prefs.themeLabel") }), h("div", { class: "settings-row__helper", text: t("prefs.themeHelper") })),
    control,
  );
}

function buildLanguageControl() {
  const currentLocale = getLocale();
  const control = h("div", { class: "segmented lang-segmented", role: "group", "aria-label": t("prefs.langAria") });
  for (const opt of LANGUAGE_OPTIONS) {
    control.append(
      h(
        "button",
        {
          type: "button",
          class: "segmented__btn lang-option-btn",
          "aria-pressed": currentLocale === opt.key ? "true" : "false",
          dataset: { langOption: opt.key },
          onClick: () => {
            const hadQueryOverride = hasQueryLocaleOverride();
            if (getLocale() !== opt.key || hadQueryOverride) {
              setLocale(opt.key, { persist: true });
            }
            if (hadQueryOverride) {
              clearQueryLocaleParam();
            }
          },
        },
        h("span", { text: opt.label }),
      ),
    );
  }
  return h(
    "div",
    { class: "settings-pref-item" },
    h("div", {}, h("div", { class: "settings-row__label", text: t("prefs.langLabel") }), h("div", { class: "settings-row__helper", text: t("prefs.langHelper") })),
    control,
  );
}

export function buildPreferencesSection({ onThemeUpdated } = {}) {
  return h(
    "section",
    { class: "settings-theme-row settings-prefs", "aria-label": t("prefs.title") },
    buildThemeControl(onThemeUpdated),
    buildLanguageControl(),
  );
}
