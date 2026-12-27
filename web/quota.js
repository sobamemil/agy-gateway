import { h } from "./dom.js";
import { formatClock, formatCountdown, quotaTone } from "./format.js";
import { t } from "./i18n.js";

/**
 * Shared quota bar unit.
 * window: { pct: number|null, resetAt: string|null, disabled: boolean }
 */
export function buildQuotaBar({ label, window, mutedText, stale = false, now = Date.now(), ariaPrefix = "" }) {
  const muted = !window || window.disabled || window.pct === null;
  const pct = muted ? null : window.pct;
  const tone = muted ? "muted" : quotaTone(pct);
  const isStale = stale && !muted;
  const resetText = muted ? mutedText : isStale ? t("common.stale") : formatCountdown(window.resetAt, now);
  const valueText = muted ? "–" : `${pct}%`;
  const track = h(
    "div",
    {
      class: "quota__track",
      role: "progressbar",
      "aria-label": t("quota.barAria", { prefix: ariaPrefix ? `${ariaPrefix}` : "", label }).trim(),
      "aria-valuemin": "0",
      "aria-valuemax": "100",
      "aria-valuenow": String(pct ?? 0),
      "aria-valuetext": muted ? mutedText : t("quota.valueText", { pct, reset: resetText }),
    },
    h("span", { class: "quota__fill", "aria-hidden": "true", style: { width: `${pct ?? 0}%` } }),
  );
  return h(
    "div",
    { class: `quota${isStale ? " is-stale" : ""}`, "data-tone": tone },
    h("div", { class: "quota__head" }, h("span", { class: "quota__label", text: label }), h("span", { class: "quota__value", text: valueText })),
    track,
    h("div", { class: "quota__reset", text: resetText }),
  );
}

export function buildServiceBlock({ title, mark = null, bars, stale = false, now = Date.now() }) {
  return h(
    "div",
    { class: "service" },
    h("div", { class: "service__head" }, h("span", { class: "service__title", text: title }), mark ? h("span", { class: "service__mark", text: mark }) : null),
    h(
      "div",
      { class: "service__bars" },
      bars.map((bar) => buildQuotaBar({ ...bar, stale, now })),
    ),
  );
}

function emptyWindows(mutedText) {
  return [
    { label: t("quota.h5"), window: null, mutedText },
    { label: t("quota.weekly"), window: null, mutedText },
  ];
}

/** Account-row quota area: Gemini block | divider | Claude 3P block. */
export function buildAccountQuotas(vm, { stale = false, now = Date.now() } = {}) {
  const unsupportedText = t("common.unsupported");
  const noDataText = t("common.noData");
  const geminiBars = vm.hasQuota
    ? [
        { label: t("quota.h5"), window: vm.gemini.h5, mutedText: unsupportedText, ariaPrefix: "Gemini" },
        { label: t("quota.weekly"), window: vm.gemini.weekly, mutedText: unsupportedText, ariaPrefix: "Gemini" },
      ]
    : emptyWindows(noDataText).map((bar) => ({ ...bar, ariaPrefix: "Gemini" }));
  const claude = vm.claude3p;
  const claudeSupported = Boolean(claude) && !claude.unsupported;
  const claudeBars = claudeSupported
    ? [
        { label: t("quota.h5"), window: claude.h5, mutedText: unsupportedText, ariaPrefix: "Claude 3P" },
        { label: t("quota.weekly"), window: claude.weekly, mutedText: unsupportedText, ariaPrefix: "Claude 3P" },
      ]
    : vm.hasQuota
      ? emptyWindows(unsupportedText).map((bar) => ({ ...bar, ariaPrefix: "Claude 3P" }))
      : emptyWindows(noDataText).map((bar) => ({ ...bar, ariaPrefix: "Claude 3P" }));
  return h(
    "div",
    { class: "quotas" },
    buildServiceBlock({ title: "Gemini", bars: geminiBars, stale, now }),
    h("div", { class: "quotas__divider", "aria-hidden": "true" }),
    buildServiceBlock({
      title: "Claude 3P",
      mark: vm.hasQuota && claude && claude.unsupported ? unsupportedText : null,
      bars: claudeBars,
      stale,
      now,
    }),
  );
}

/** Quota preview panel for add-account step 3. quota may be null (missing snapshot). */
export function buildQuotaPreview({ quota, stale = false, now = Date.now(), captionNote = null, time = new Date() }) {
  const hasQuota = Boolean(quota && typeof quota === "object");
  const unsupportedText = t("common.unsupported");
  const noDataText = t("common.noData");
  const windowOf = (key) => {
    const raw = hasQuota ? quota[key] : null;
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const pct = typeof raw.remainingPct === "number" && Number.isFinite(raw.remainingPct) ? Math.max(0, Math.min(100, Math.round(raw.remainingPct))) : null;
    return { pct, resetAt: typeof raw.resetAt === "string" ? raw.resetAt : null, disabled: Boolean(raw.disabled) };
  };
  const gemini5h = windowOf("gemini5h");
  const geminiWeekly = windowOf("geminiWeekly");
  const third5h = windowOf("thirdParty5h");
  const thirdWeekly = windowOf("thirdPartyWeekly");
  const unsupported3p = hasQuota && Boolean(third5h?.disabled && thirdWeekly?.disabled);
  const geminiBars = hasQuota
    ? [
        { label: t("quota.h5"), window: gemini5h, mutedText: unsupportedText, ariaPrefix: "Gemini" },
        { label: t("quota.weekly"), window: geminiWeekly, mutedText: unsupportedText, ariaPrefix: "Gemini" },
      ]
    : emptyWindows(noDataText).map((bar) => ({ ...bar, ariaPrefix: "Gemini" }));
  const claudeBars = hasQuota && !unsupported3p
    ? [
        { label: t("quota.h5"), window: third5h, mutedText: unsupportedText, ariaPrefix: "Claude 3P" },
        { label: t("quota.weekly"), window: thirdWeekly, mutedText: unsupportedText, ariaPrefix: "Claude 3P" },
      ]
    : hasQuota
      ? emptyWindows(unsupportedText).map((bar) => ({ ...bar, ariaPrefix: "Claude 3P" }))
      : emptyWindows(noDataText).map((bar) => ({ ...bar, ariaPrefix: "Claude 3P" }));
  const captionLeft = h("span", {}, h("span", { text: t("quota.justFetched") }), captionNote ? h("span", { class: "quota-preview__ok", text: ` · ${captionNote}` }) : null);
  return h(
    "div",
    { class: "quota-preview" },
    h("div", { class: "quota-preview__caption" }, captionLeft, h("span", { class: "quota-preview__time", text: formatClock(time) })),
    h(
      "div",
      { class: "quotas" },
      buildServiceBlock({ title: "Gemini", bars: geminiBars, stale, now }),
      h("div", { class: "quotas__divider", "aria-hidden": "true" }),
      buildServiceBlock({ title: "Claude 3P", mark: unsupported3p ? unsupportedText : null, bars: claudeBars, stale, now }),
    ),
  );
}
