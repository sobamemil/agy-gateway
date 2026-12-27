import { h } from "./dom.js";
import { formatClock, formatCountdown, quotaTone } from "./format.js";

/**
 * Shared quota bar unit.
 * window: { pct: number|null, resetAt: string|null, disabled: boolean }
 * mutedText: "미지원" | "데이터 없음"
 */
export function buildQuotaBar({ label, window, mutedText, stale = false, now = Date.now(), ariaPrefix = "" }) {
  const muted = !window || window.disabled || window.pct === null;
  const pct = muted ? null : window.pct;
  const tone = muted ? "muted" : quotaTone(pct);
  const isStale = stale && !muted;
  const resetText = muted ? mutedText : isStale ? "업데이트 지연" : formatCountdown(window.resetAt, now);
  const valueText = muted ? "–" : `${pct}%`;
  const track = h(
    "div",
    {
      class: "quota__track",
      role: "progressbar",
      "aria-label": `${ariaPrefix ? `${ariaPrefix} ` : ""}${label} 잔여량`,
      "aria-valuemin": "0",
      "aria-valuemax": "100",
      "aria-valuenow": String(pct ?? 0),
      "aria-valuetext": muted ? mutedText : `${pct}%, ${resetText}`,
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
    { label: "5시간", window: null, mutedText },
    { label: "주간", window: null, mutedText },
  ];
}

/** Account-row quota area: Gemini block | divider | Claude 3P block. */
export function buildAccountQuotas(vm, { stale = false, now = Date.now() } = {}) {
  const geminiBars = vm.hasQuota
    ? [
        { label: "5시간", window: vm.gemini.h5, mutedText: "미지원", ariaPrefix: "Gemini" },
        { label: "주간", window: vm.gemini.weekly, mutedText: "미지원", ariaPrefix: "Gemini" },
      ]
    : emptyWindows("데이터 없음").map((bar) => ({ ...bar, ariaPrefix: "Gemini" }));
  const claude = vm.claude3p;
  const claudeSupported = Boolean(claude) && !claude.unsupported;
  const claudeBars = claudeSupported
    ? [
        { label: "5시간", window: claude.h5, mutedText: "미지원", ariaPrefix: "Claude 3P" },
        { label: "주간", window: claude.weekly, mutedText: "미지원", ariaPrefix: "Claude 3P" },
      ]
    : vm.hasQuota
      ? emptyWindows("미지원").map((bar) => ({ ...bar, ariaPrefix: "Claude 3P" }))
      : emptyWindows("데이터 없음").map((bar) => ({ ...bar, ariaPrefix: "Claude 3P" }));
  return h(
    "div",
    { class: "quotas" },
    buildServiceBlock({ title: "Gemini", bars: geminiBars, stale, now }),
    h("div", { class: "quotas__divider", "aria-hidden": "true" }),
    buildServiceBlock({
      title: "Claude 3P",
      mark: vm.hasQuota && claude && claude.unsupported ? "미지원" : null,
      bars: claudeBars,
      stale,
      now,
    }),
  );
}

/** Quota preview panel for add-account step 3. quota may be null (missing snapshot). */
export function buildQuotaPreview({ quota, stale = false, now = Date.now(), captionNote = null, time = new Date() }) {
  const hasQuota = Boolean(quota && typeof quota === "object");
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
        { label: "5시간", window: gemini5h, mutedText: "미지원", ariaPrefix: "Gemini" },
        { label: "주간", window: geminiWeekly, mutedText: "미지원", ariaPrefix: "Gemini" },
      ]
    : emptyWindows("데이터 없음").map((bar) => ({ ...bar, ariaPrefix: "Gemini" }));
  const claudeBars = hasQuota && !unsupported3p
    ? [
        { label: "5시간", window: third5h, mutedText: "미지원", ariaPrefix: "Claude 3P" },
        { label: "주간", window: thirdWeekly, mutedText: "미지원", ariaPrefix: "Claude 3P" },
      ]
    : hasQuota
      ? emptyWindows("미지원").map((bar) => ({ ...bar, ariaPrefix: "Claude 3P" }))
      : emptyWindows("데이터 없음").map((bar) => ({ ...bar, ariaPrefix: "Claude 3P" }));
  const captionLeft = h("span", {}, h("span", { text: "방금 확인한 쿼터" }), captionNote ? h("span", { class: "quota-preview__ok", text: ` · ${captionNote}` }) : null);
  return h(
    "div",
    { class: "quota-preview" },
    h("div", { class: "quota-preview__caption" }, captionLeft, h("span", { class: "quota-preview__time", text: formatClock(time) })),
    h(
      "div",
      { class: "quotas" },
      buildServiceBlock({ title: "Gemini", bars: geminiBars, stale, now }),
      h("div", { class: "quotas__divider", "aria-hidden": "true" }),
      buildServiceBlock({ title: "Claude 3P", mark: unsupported3p ? "미지원" : null, bars: claudeBars, stale, now }),
    ),
  );
}
