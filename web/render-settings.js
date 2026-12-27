import { h, clear, sk, pill, buildBanner, emptyBlock, makeButton, setBusy } from "./dom.js";
import { icon } from "./icons.js";
import { store, actions, DEFAULT_SETTINGS } from "./state.js";
import { formatClock } from "./format.js";
import { t } from "./i18n.js";
import { buildPreferencesSection } from "./render-preferences.js";

const AUTO_HIGHLIGHTS = [
  { titleKey: "settings.autoHighlight1Title", descKey: "settings.autoHighlight1Desc" },
  { titleKey: "settings.autoHighlight2Title", descKey: "settings.autoHighlight2Desc" },
  { titleKey: "settings.autoHighlight3Title", descKey: "settings.autoHighlight3Desc" },
];

export const STRATEGY_OPTIONS = [
  { value: "auto", titleKey: "strategy.autoTitle", subKey: "strategy.autoSub", tagKey: "strategy.recommended", descKey: "strategy.autoDesc" },
  { value: "fill_first", title: "Fill-First", subKey: "strategy.fillFirstSub", tagKey: null, descKey: "strategy.fillFirstDesc" },
  { value: "reset_drain", title: "Reset-Drain", subKey: "strategy.resetDrainSub", tagKey: null, descKey: "strategy.resetDrainDesc" },
  { value: "highest_remaining", titleKey: "strategy.highestTitle", subKey: "strategy.highestSub", tagKey: null, descKey: "strategy.highestDesc" },
];

export const NUMBER_FIELDS = [
  { key: "reservePct", group: "protect", labelKey: "settings.fieldReserveLabel", helperKey: "settings.fieldReserveHelper", suffix: "%", min: 0, max: 100, errorKey: "settings.fieldReserveErr" },
  { key: "maxConcurrentPerAccount", group: "protect", labelKey: "settings.fieldConcLabel", helperKey: "settings.fieldConcHelper", suffixKey: "settings.unitSlots", min: 1, max: 20, errorKey: "settings.fieldConcErr" },
  { key: "defaultCooldownMin", group: "protect", labelKey: "settings.fieldCooldownLabel", helperKey: "settings.fieldCooldownHelper", suffixKey: "settings.unitMin", min: 1, max: 1440, errorKey: "settings.fieldCooldownErr" },
  { key: "usagePollIntervalSec", group: "refresh", labelKey: "settings.fieldPollLabel", helperKey: "settings.fieldPollHelper", suffixKey: "settings.unitSec", min: 5, max: 3600, errorKey: "settings.fieldPollErr" },
  { key: "stickyCacheTtlMin", group: "optimize", labelKey: "settings.fieldStickyTtlLabel", helperKey: "settings.fieldStickyTtlHelper", suffixKey: "settings.unitMin", min: 5, max: 240, errorKey: "settings.fieldStickyTtlErr" },
  { key: "streamIdleTimeoutSec", group: "optimize", labelKey: "settings.fieldIdleLabel", helperKey: "settings.fieldIdleHelper", suffixKey: "settings.unitSec", min: 30, max: 1800, errorKey: "settings.fieldIdleErr" },
];

export const TOGGLE_FIELDS = [
  { key: "preferEarlierReset", labelKey: "settings.toggleResetLabel", helperKey: "settings.toggleResetHelper" },
  { key: "stickyCacheEnabled", labelKey: "settings.toggleStickyLabel", helperKey: "settings.toggleStickyHelper" },
  { key: "warmServerEnabled", labelKey: "settings.toggleWarmLabel", helperKey: "settings.toggleWarmHelper" },
];

export function normalizeStrategy(value) {
  return value === "fill_first" || value === "reset_drain" || value === "highest_remaining" ? value : "auto";
}

function toggleValue(source, key) {
  const raw = source?.[key];
  return raw === undefined ? DEFAULT_SETTINGS[key] !== false : raw !== false;
}

export function draftFromSettings(settings) {
  const source = settings ?? DEFAULT_SETTINGS;
  const draft = {
    strategy: normalizeStrategy(source.strategy),
    preferEarlierReset: toggleValue(source, "preferEarlierReset"),
    stickyCacheEnabled: toggleValue(source, "stickyCacheEnabled"),
    warmServerEnabled: toggleValue(source, "warmServerEnabled"),
  };
  for (const field of NUMBER_FIELDS) draft[field.key] = String(source[field.key] ?? DEFAULT_SETTINGS[field.key]);
  return draft;
}

export function validateSettingsFieldKey(field, rawValue) {
  const raw = String(rawValue ?? "").trim();
  if (!/^-?\d+$/.test(raw)) return field.errorKey;
  const value = Number.parseInt(raw, 10);
  return value < field.min || value > field.max ? field.errorKey : "";
}

export function validateSettingsField(field, rawValue) {
  const key = validateSettingsFieldKey(field, rawValue);
  return key ? t(key) : "";
}

export function validateSettingsDraft(draft) {
  const errors = {};
  let valid = true;
  for (const field of NUMBER_FIELDS) {
    const errorKey = validateSettingsFieldKey(field, draft[field.key]);
    if (errorKey) { errors[field.key] = errorKey; valid = false; }
  }
  return { valid, errors };
}

export function settingsPatchFromDraft(draft) {
  const patch = { strategy: normalizeStrategy(draft.strategy) };
  for (const field of NUMBER_FIELDS) patch[field.key] = Number.parseInt(String(draft[field.key]).trim(), 10);
  for (const field of TOGGLE_FIELDS) patch[field.key] = Boolean(draft[field.key]);
  return patch;
}

function draftState() {
  const saved = store.settings ?? DEFAULT_SETTINGS;
  const draft = store.draft ?? draftFromSettings(saved);
  let differs = normalizeStrategy(draft.strategy) !== normalizeStrategy(DEFAULT_SETTINGS.strategy);
  let savedDiffers = normalizeStrategy(saved.strategy) !== normalizeStrategy(DEFAULT_SETTINGS.strategy);
  let dirty = normalizeStrategy(draft.strategy) !== normalizeStrategy(saved.strategy);
  for (const field of NUMBER_FIELDS) {
    const raw = String(draft[field.key] ?? "").trim();
    const savedRaw = String(saved[field.key] ?? DEFAULT_SETTINGS[field.key]);
    if (raw !== String(DEFAULT_SETTINGS[field.key])) differs = true;
    if (savedRaw !== String(DEFAULT_SETTINGS[field.key])) savedDiffers = true;
    if (raw !== savedRaw) dirty = true;
  }
  for (const field of TOGGLE_FIELDS) {
    const current = Boolean(draft[field.key]);
    const savedFlag = toggleValue(saved, field.key);
    const defaultFlag = toggleValue(DEFAULT_SETTINGS, field.key);
    if (current !== defaultFlag) differs = true;
    if (savedFlag !== defaultFlag) savedDiffers = true;
    if (current !== savedFlag) dirty = true;
  }
  const validation = validateSettingsDraft(draft);
  return { saved, draft, differs, savedDiffers, dirty, valid: validation.valid, errors: validation.errors };
}

function advancedSummaryState(state) {
  if (state.dirty) return { text: t("settings.advPending"), isCustom: false, isPending: true };
  if (state.savedDiffers) return { text: t("settings.advCustom"), isCustom: true, isPending: false };
  return { text: t("settings.advDefault"), isCustom: false, isPending: false };
}

function paintAdvancedSummary(statusNode, state) {
  const summary = advancedSummaryState(state);
  statusNode.textContent = summary.text;
  statusNode.classList.toggle("is-custom", summary.isCustom);
  statusNode.classList.toggle("is-pending", summary.isPending);
}

function heroViewModel(savedStrategy, draftStrategy) {
  const savedAuto = savedStrategy === "auto";
  const draftAuto = draftStrategy === "auto";
  if (savedAuto && draftAuto) return { active: true, kind: "ok", label: t("settings.heroActive"), note: "", showSwitch: false };
  if (savedAuto && !draftAuto) return { active: false, kind: "wait", label: t("settings.heroPending"), note: t("settings.heroPendingManual"), showSwitch: true };
  if (!savedAuto && draftAuto) return { active: false, kind: "wait", label: t("settings.heroPending"), note: t("settings.heroPendingAuto"), showSwitch: false };
  return { active: false, kind: "wait", label: t("settings.heroManual"), note: "", showSwitch: true };
}

function paintHero(heroRefs, state, saving) {
  const view = heroViewModel(normalizeStrategy(state.saved.strategy), normalizeStrategy(state.draft.strategy));
  heroRefs.card.className = `settings-auto-card${view.active ? " is-active" : " is-manual"}`;
  clear(heroRefs.pillSlot, pill(view.kind, view.label));
  heroRefs.switchButton.hidden = !view.showSwitch;
  heroRefs.switchButton.disabled = saving;
  heroRefs.note.textContent = view.note;
  heroRefs.note.hidden = !view.note;
}

function buildSkeleton() {
  return h("div", { class: "settings-panel", "aria-busy": "true" }, h("div", { class: "settings-skeleton" }, sk(120, 16), sk("100%", 36), sk("100%", 56, 8)));
}

function switchToAuto() {
  if (store.saving || !store.draft || normalizeStrategy(store.draft.strategy) === "auto") return;
  store.draft.strategy = "auto";
  store.savedAt = null;
  store.saveError = false;
  actions.updateSettingsUi();
}

function buildAutoHeroCard(state, saving) {
  const pillSlot = h("span", { class: "settings-auto-card__pill" });
  const switchButton = makeButton({ variant: "ghost", label: t("settings.switchToAuto"), onClick: () => switchToAuto(), className: "settings-auto-switch" });
  const note = h("p", { class: "settings-auto-card__note" });
  const list = h("ul", { class: "settings-auto-list" }, AUTO_HIGHLIGHTS.map((item) => h("li", { class: "settings-auto-list__item" }, h("span", { class: "settings-auto-list__title", text: t(item.titleKey) }), h("span", { class: "settings-auto-list__desc", text: t(item.descKey) }))));
  const card = h(
    "section",
    { class: "settings-auto-card", "aria-labelledby": "settings-auto-title" },
    h("div", { class: "settings-auto-card__head" }, h("div", { class: "settings-auto-card__heading" }, h("h3", { class: "settings-auto-card__title", id: "settings-auto-title", text: t("settings.autoTitle") })), h("div", { class: "settings-auto-card__status" }, pillSlot, switchButton)),
    h("p", { class: "settings-auto-card__desc", text: t("strategy.autoDesc") }),
    note,
    list,
  );
  const heroRefs = { card, pillSlot, switchButton, note };
  paintHero(heroRefs, state, saving);
  return heroRefs;
}

function buildRadioRow(option, selected, disabled) {
  const input = h("input", { type: "radio", name: "strategy", value: option.value, checked: selected, disabled });
  const titleText = option.titleKey ? t(option.titleKey) : option.title;
  const row = h(
    "label",
    { class: `radio-row${selected ? " is-selected" : ""}`, dataset: { radio: option.value } },
    input,
    h("span", { class: "radio-mark", "aria-hidden": "true" }),
    h(
      "span",
      { class: "radio-row__text" },
      h("span", { class: "radio-row__title" }, titleText, option.tagKey ? h("span", { class: "tag-rec", text: t(option.tagKey) }) : null, option.subKey ? h("span", { class: "radio-row__sub", text: t(option.subKey) }) : null),
      h("span", { class: "radio-row__desc", text: t(option.descKey) }),
    ),
  );
  return { row, input };
}

function buildStrategyGroup(state, saving, toggleBuilder) {
  const current = normalizeStrategy(state.draft.strategy);
  const entries = STRATEGY_OPTIONS.map((option) => ({ option, ...buildRadioRow(option, current === option.value, saving) }));
  const group = h("div", { class: "radio-group" });
  const onChange = (value) => {
    if (!store.draft || normalizeStrategy(store.draft.strategy) === value) return;
    store.draft.strategy = value;
    store.savedAt = null;
    store.saveError = false;
    actions.updateSettingsUi();
  };
  for (const entry of entries) {
    entry.input.addEventListener("change", () => onChange(entry.option.value));
    group.append(entry.row);
  }
  const routingRow = toggleBuilder(TOGGLE_FIELDS[0], state, saving);
  const node = h(
    "div",
    { class: "settings-group", role: "group", "aria-labelledby": "settings-group-strategy" },
    h("h3", { class: "settings-group__head", id: "settings-group-strategy", text: t("settings.groupStrategy") }),
    group,
    h("div", { class: "settings-group__rows" }, routingRow),
  );
  return { node, radioEntries: entries };
}

function buildToggleRow(field, state, saving) {
  const checked = Boolean(state.draft[field.key]);
  const input = h("input", { type: "checkbox", role: "switch", id: `setting-${field.key}`, class: "toggle__input", checked, disabled: saving });
  const stateLabel = h("span", { class: "toggle__state", text: checked ? t("settings.toggleOn") : t("settings.toggleOff") });
  const control = h("label", { class: "toggle", for: `setting-${field.key}` }, input, h("span", { class: "toggle__track", "aria-hidden": "true" }, h("span", { class: "toggle__thumb" })), stateLabel);
  const row = h(
    "div",
    { class: `settings-row toggle-row${checked ? " is-checked" : ""}` },
    h("div", {}, h("label", { class: "settings-row__label", for: `setting-${field.key}`, text: t(field.labelKey) }), h("div", { class: "settings-row__helper", text: t(field.helperKey) })),
    control,
  );
  input.addEventListener("change", () => {
    if (!store.draft) return;
    store.draft[field.key] = input.checked;
    store.savedAt = null;
    store.saveError = false;
    row.classList.toggle("is-checked", input.checked);
    stateLabel.textContent = input.checked ? t("settings.toggleOn") : t("settings.toggleOff");
    actions.updateSettingsUi();
  });
  return row;
}

function buildNumberRow(field, state, saving, handlers) {
  const input = h("input", {
    type: "number",
    id: `setting-${field.key}`,
    inputmode: "numeric",
    autocomplete: "off",
    min: String(field.min),
    max: String(field.max),
    step: "1",
    value: String(state.draft[field.key] ?? ""),
    disabled: saving,
    "aria-describedby": `setting-${field.key}-error`,
  });
  const errorKey = store.settingsFieldErrors?.[field.key] ?? "";
  const errorText = errorKey ? t(errorKey) : "";
  if (errorText) {
    input.classList.add("is-invalid");
    input.setAttribute("aria-invalid", "true");
  }
  const errorNode = h("div", { class: "num-field__error", id: `setting-${field.key}-error`, text: errorText, hidden: !errorText });
  handlers.push({ field, input, errorNode });
  const suffix = field.suffixKey ? t(field.suffixKey) : field.suffix;
  return h(
    "div",
    { class: "settings-row" },
    h("div", {}, h("label", { class: "settings-row__label", for: `setting-${field.key}`, text: t(field.labelKey) }), h("div", { class: "settings-row__helper", text: t(field.helperKey) })),
    h("div", { class: "num-wrap" }, h("div", { class: "num-field" }, input, h("span", { class: "num-field__suffix", "aria-hidden": "true", text: suffix })), errorNode),
  );
}

function paintFieldError(entry, message) {
  entry.errorNode.textContent = message;
  entry.errorNode.hidden = !message;
  entry.input.classList.toggle("is-invalid", Boolean(message));
  if (message) entry.input.setAttribute("aria-invalid", "true");
  else entry.input.removeAttribute("aria-invalid");
}

function paintFeedback(feedback, state) {
  if (store.saving) { clear(feedback); return; }
  if (state.dirty && state.valid) {
    feedback.className = "settings-feedback settings-feedback--warn";
    clear(feedback, t("settings.feedbackUnsaved"));
    return;
  }
  if (!state.dirty && store.savedAt) {
    feedback.className = "settings-feedback settings-feedback--ok";
    clear(feedback, icon("check"), h("span", { text: t("settings.feedbackSaved", { time: formatClock(store.savedAt) }) }));
    return;
  }
  feedback.className = "settings-feedback";
  clear(feedback);
}

function createUiRefs(refs) {
  actions.updateSettingsUi = () => {
    const state = draftState();
    const strategy = normalizeStrategy(state.draft.strategy);
    store.settingsDirty = state.dirty;
    store.settingsInvalid = !state.valid;
    for (const entry of refs.radioEntries) {
      const selected = entry.option.value === strategy;
      entry.row.classList.toggle("is-selected", selected);
      if (entry.input.checked !== selected) entry.input.checked = selected;
    }
    paintHero(refs.heroRefs, state, store.saving);
    if (!store.saveError) clear(refs.bannerSlot);
    refs.saveButton.disabled = store.saving || !state.dirty || !state.valid;
    refs.resetButton.classList.toggle("is-placeholder", !state.differs);
    refs.resetButton.disabled = store.saving;
    paintAdvancedSummary(refs.advancedStatus, state);
    paintFeedback(refs.feedback, state);
    actions.updateTabDot();
  };
  return refs;
}

function rowsForGroup(groupKey) {
  return NUMBER_FIELDS.filter((field) => field.group === groupKey);
}

function buildAdvancedSection(state, saving, fields) {
  const strategy = buildStrategyGroup(state, saving, (field, cur, busy) => buildToggleRow(field, cur, busy));
  const protectionRows = rowsForGroup("protect").map((field) => buildNumberRow(field, state, saving, fields));
  const optimize = rowsForGroup("optimize");
  const optimizeRows = [buildToggleRow(TOGGLE_FIELDS[1], state, saving), buildNumberRow(optimize[0], state, saving, fields), buildToggleRow(TOGGLE_FIELDS[2], state, saving), buildNumberRow(optimize[1], state, saving, fields)];
  const refreshRow = buildNumberRow(rowsForGroup("refresh")[0], state, saving, fields);
  const statusNode = h("span", { class: "settings-advanced__status" });
  paintAdvancedSummary(statusNode, state);
  const isOpen = store.settingsAdvancedOpen === null ? state.differs : Boolean(store.settingsAdvancedOpen);
  const details = h(
    "details",
    { class: "settings-advanced", open: isOpen },
    h("summary", { class: "settings-advanced__summary" }, h("span", { class: "settings-advanced__title" }, icon("chevron-right", 14), h("span", { text: t("settings.advancedTitle") })), statusNode),
    h(
      "div",
      { class: "settings-advanced__body" },
      strategy.node,
      h("div", { class: "settings-group", role: "group", "aria-labelledby": "settings-group-protect" }, h("h3", { class: "settings-group__head", id: "settings-group-protect", text: t("settings.groupProtect") }), h("div", { class: "settings-group__rows" }, protectionRows)),
      h("div", { class: "settings-group", role: "group", "aria-labelledby": "settings-group-optimize" }, h("h3", { class: "settings-group__head", id: "settings-group-optimize", text: t("settings.groupOptimize") }), h("div", { class: "settings-group__rows" }, optimizeRows)),
      h("div", { class: "settings-group", role: "group", "aria-labelledby": "settings-group-refresh" }, h("h3", { class: "settings-group__head", id: "settings-group-refresh", text: t("settings.groupRefresh") }), h("div", { class: "settings-group__rows" }, refreshRow)),
    ),
  );
  details.addEventListener("toggle", () => { store.settingsAdvancedOpen = details.open; });
  return { details, statusNode, radioEntries: strategy.radioEntries };
}

function buildPanelDom(state, saving, fields) {
  const heroRefs = buildAutoHeroCard(state, saving);
  const prefsRow = buildPreferencesSection({ onThemeUpdated: () => renderSettings() });
  const advanced = buildAdvancedSection(state, saving, fields);
  const resetButton = makeButton({ variant: "ghost", label: t("settings.resetDefaults"), onClick: () => actions.resetSettingsDraft(), className: "settings-reset" });
  resetButton.classList.toggle("is-placeholder", !state.differs);
  resetButton.disabled = saving;
  const feedback = h("span", { class: "settings-feedback", role: "status", "aria-live": "polite" });
  const saveButton = makeButton({ variant: "primary", label: t("settings.saveChanges"), onClick: () => actions.saveSettings(), className: "settings-save" });
  saveButton.disabled = saving || !state.dirty || !state.valid;
  if (saving) setBusy(saveButton, true, t("common.saving"), null, t("settings.saveChanges"));
  const bannerSlot = h("div", { class: "settings-banner" });
  if (store.saveError) {
    bannerSlot.append(buildBanner({ kind: "error", text: t("settings.saveError"), actionLabel: t("common.retry"), onAction: () => actions.saveSettings() }));
  }
  const panel = h("div", { class: "settings-panel" }, heroRefs.card, prefsRow, advanced.details, bannerSlot, h("div", { class: "settings-footer" }, resetButton, h("div", { class: "settings-footer__end" }, feedback, saveButton)));
  if (saving) panel.setAttribute("aria-busy", "true");
  return { panel, bannerSlot, resetButton, feedback, saveButton, advancedStatus: advanced.statusNode, heroRefs, radioEntries: advanced.radioEntries };
}

function wireFieldEvents(fields) {
  for (const entry of fields) {
    entry.input.addEventListener("input", () => {
      if (!store.draft) return;
      store.draft[entry.field.key] = entry.input.value;
      store.savedAt = null;
      store.saveError = false;
      if (store.settingsFieldErrors?.[entry.field.key]) {
        delete store.settingsFieldErrors[entry.field.key];
        paintFieldError(entry, "");
      }
      actions.updateSettingsUi();
    });
    entry.input.addEventListener("blur", () => {
      const errorKey = validateSettingsFieldKey(entry.field, entry.input.value);
      store.settingsFieldErrors = { ...(store.settingsFieldErrors ?? {}), [entry.field.key]: errorKey };
      paintFieldError(entry, errorKey ? t(errorKey) : "");
      actions.updateSettingsUi();
    });
  }
}

export function renderSettings() {
  const slot = document.getElementById("settings-slot");
  if (!slot) return;
  if (!store.settingsLoaded) {
    store.settingsDirty = false;
    actions.updateTabDot();
    if (store.settingsError) {
      clear(slot, h("div", { class: "settings-panel" }, emptyBlock({ title: t("settings.loadErrorTitle"), body: t("settings.loadErrorBody"), actionLabel: t("common.reload"), onAction: () => actions.reloadSettings(), iconName: "alert" })));
      return;
    }
    clear(slot, buildSkeleton());
    return;
  }
  if (!store.draft) store.draft = draftFromSettings(store.settings);
  const state = draftState();
  const fields = [];
  const refs = buildPanelDom(state, Boolean(store.saving), fields);
  clear(slot, refs.panel);
  createUiRefs({ fields, ...refs });
  wireFieldEvents(fields);
  store.settingsDirty = state.dirty;
  store.settingsInvalid = !state.valid;
  paintFeedback(refs.feedback, state);
  actions.updateTabDot();
}
