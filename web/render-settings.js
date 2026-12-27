import { h, clear, sk, pill, buildBanner, emptyBlock, makeButton, setBusy } from "./dom.js";
import { icon } from "./icons.js";
import { store, actions, DEFAULT_SETTINGS } from "./state.js";
import { formatClock } from "./format.js";

const AUTO_DESC = "대화가 이어지면 같은 계정을 유지하고, 초기화가 임박한 잔여량을 먼저 쓰며, 혼잡하거나 한도에 도달한 계정은 자동으로 우회합니다.";
const AUTO_HIGHLIGHTS = [
  { title: "멀티턴 캐시 재사용", desc: "같은 대화의 다음 턴을 동일 계정으로 유지합니다." },
  { title: "초기화 임박 잔여량 우선", desc: "5시간 60분·주간 12시간 이내 초기화 계정을 먼저 씁니다." },
  { title: "혼잡·한도 도달 시 자동 우회", desc: "여유 슬롯과 잔여량을 계산해 혼잡한 계정을 피합니다." },
];

export const STRATEGY_OPTIONS = [
  { value: "auto", title: "자동 최적화", sub: "기본값", tag: "권장", desc: AUTO_DESC },
  { value: "fill_first", title: "Fill-First", sub: "주력 집중", tag: null, desc: "우선순위가 높은 계정부터 잔여량을 채웁니다. 예비 잔여량 아래로 내려가면 다음 계정을 씁니다." },
  { value: "reset_drain", title: "Reset-Drain", sub: "초기화 임박 우선", tag: null, desc: "초기화가 임박한 계정부터 남은 잔여량을 먼저 씁니다. 곧 사라질 잔여량을 놓치지 않을 때 유용합니다." },
  { value: "highest_remaining", title: "Highest-Remaining", sub: "잔여량 최대", tag: null, desc: "5시간·주간 중 더 적은 잔여량이 가장 높은 계정을 먼저 씁니다." },
];

export const NUMBER_FIELDS = [
  { key: "reservePct", group: "protect", label: "예비 잔여량", helper: "이 값 이하로 남은 계정은 새 호출에 쓰지 않습니다.", suffix: "%", min: 0, max: 100, error: "0에서 100 사이의 정수를 입력하세요." },
  { key: "maxConcurrentPerAccount", group: "protect", label: "계정당 최대 동시 요청", helper: "한 계정에 동시에 보낼 수 있는 요청 수입니다.", suffix: "개", min: 1, max: 20, error: "1에서 20 사이의 정수를 입력하세요." },
  { key: "defaultCooldownMin", group: "protect", label: "쿨다운", helper: "한도 소진이나 일시 오류가 난 계정을 잠시 제외합니다.", suffix: "분", min: 1, max: 1440, error: "1에서 1440 사이의 정수를 입력하세요." },
  { key: "usagePollIntervalSec", group: "refresh", label: "자동 갱신 주기", helper: "계정 쿼터를 자동으로 다시 확인하는 간격입니다. 5초에서 3600초 사이로 설정하세요.", suffix: "초", min: 5, max: 3600, error: "5에서 3600 사이의 정수를 입력하세요." },
  { key: "stickyCacheTtlMin", group: "optimize", label: "캐시 유지 시간", helper: "세션 캐시를 유지하는 시간입니다. 5분에서 240분 사이로 설정하세요.", suffix: "분", min: 5, max: 240, error: "5에서 240 사이의 정수를 입력하세요." },
  { key: "streamIdleTimeoutSec", group: "optimize", label: "스트림 무응답 타임아웃", helper: "Mac 슬립 클록 점프 자동 보정", suffix: "초", min: 30, max: 1800, error: "30에서 1800 사이의 정수를 입력하세요." },
];

export const TOGGLE_FIELDS = [
  { key: "preferEarlierReset", label: "초기화 임박 계정 우선", helper: "같은 조건이면 초기화가 임박한 계정을 먼저 씁니다." },
  { key: "stickyCacheEnabled", label: "멀티턴 세션 캐시 재사용", helper: "같은 대화의 다음 턴을 같은 계정으로 보내 캐시를 재사용합니다." },
  { key: "warmServerEnabled", label: "격리 계정 워밍업 서버", helper: "격리 계정 유휴 15분 후 자동 종료" },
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
  for (const field of NUMBER_FIELDS) {
    const raw = source[field.key];
    draft[field.key] = String(raw === undefined || raw === null ? DEFAULT_SETTINGS[field.key] : raw);
  }
  return draft;
}

export function validateSettingsField(field, rawValue) {
  const raw = String(rawValue ?? "").trim();
  if (!/^-?\d+$/.test(raw)) {
    return field.error;
  }
  const value = Number.parseInt(raw, 10);
  if (value < field.min || value > field.max) {
    return field.error;
  }
  return "";
}

export function validateSettingsDraft(draft) {
  const errors = {};
  let valid = true;
  for (const field of NUMBER_FIELDS) {
    const message = validateSettingsField(field, draft[field.key]);
    if (message) {
      errors[field.key] = message;
      valid = false;
    }
  }
  return { valid, errors };
}

export function settingsPatchFromDraft(draft) {
  const patch = { strategy: normalizeStrategy(draft.strategy) };
  for (const field of NUMBER_FIELDS) {
    patch[field.key] = Number.parseInt(String(draft[field.key]).trim(), 10);
  }
  for (const field of TOGGLE_FIELDS) {
    patch[field.key] = Boolean(draft[field.key]);
  }
  return patch;
}

function draftState() {
  const saved = store.settings ?? DEFAULT_SETTINGS;
  const draft = store.draft ?? draftFromSettings(saved);
  let differs = normalizeStrategy(draft.strategy) !== normalizeStrategy(DEFAULT_SETTINGS.strategy);
  let dirty = normalizeStrategy(draft.strategy) !== normalizeStrategy(saved.strategy);
  for (const field of NUMBER_FIELDS) {
    const raw = String(draft[field.key] ?? "").trim();
    if (raw !== String(DEFAULT_SETTINGS[field.key])) {
      differs = true;
    }
    if (raw !== String(saved[field.key] ?? DEFAULT_SETTINGS[field.key])) {
      dirty = true;
    }
  }
  for (const field of TOGGLE_FIELDS) {
    const current = Boolean(draft[field.key]);
    if (current !== toggleValue(DEFAULT_SETTINGS, field.key)) {
      differs = true;
    }
    if (current !== toggleValue(saved, field.key)) {
      dirty = true;
    }
  }
  const validation = validateSettingsDraft(draft);
  return { saved, draft, differs, dirty, valid: validation.valid, errors: validation.errors };
}

function buildSkeleton() {
  return h(
    "div",
    { class: "settings-panel", "aria-busy": "true" },
    h(
      "div",
      { class: "settings-skeleton" },
      sk(120, 16),
      sk("100%", 36),
      sk("100%", 56, 8),
      h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "16px" } }, sk(100, 14), sk(120, 14)),
    ),
  );
}

function switchToAuto(state) {
  if (store.saving || state.draft.strategy === "auto") {
    return;
  }
  state.draft.strategy = "auto";
  store.savedAt = null;
  store.saveError = false;
  actions.renderSettings();
}

function buildAutoHeroCard(state, saving) {
  const isAuto = normalizeStrategy(state.draft.strategy) === "auto";
  const badgeSlot = h(
    "div",
    { class: "settings-auto-card__status" },
    isAuto ? pill("ok", "적용 중") : pill("wait", "수동 모드"),
  );
  if (!isAuto) {
    const resetAuto = makeButton({
      variant: "ghost",
      label: "자동 최적화로 전환",
      onClick: () => switchToAuto(state),
      className: "settings-auto-switch",
    });
    resetAuto.disabled = saving;
    badgeSlot.append(resetAuto);
  }
  const list = h(
    "ul",
    { class: "settings-auto-list" },
    AUTO_HIGHLIGHTS.map((item) =>
      h(
        "li",
        { class: "settings-auto-list__item" },
        h("span", { class: "settings-auto-list__title", text: item.title }),
        h("span", { class: "settings-auto-list__desc", text: item.desc }),
      ),
    ),
  );
  return h(
    "section",
    { class: `settings-auto-card${isAuto ? " is-active" : " is-manual"}`, "aria-labelledby": "settings-auto-title" },
    h(
      "div",
      { class: "settings-auto-card__head" },
      h("div", { class: "settings-auto-card__heading" }, h("h3", { class: "settings-auto-card__title", id: "settings-auto-title", text: "자동 최적화" })),
      badgeSlot,
    ),
    h("p", { class: "settings-auto-card__desc", text: AUTO_DESC }),
    list,
  );
}

function buildRadioRow(option, selected, disabled) {
  const input = h("input", { type: "radio", name: "strategy", value: option.value, checked: selected, disabled });
  const row = h(
    "label",
    { class: `radio-row${selected ? " is-selected" : ""}`, dataset: { radio: option.value } },
    input,
    h("span", { class: "radio-mark", "aria-hidden": "true" }),
    h(
      "span",
      { class: "radio-row__text" },
      h("span", { class: "radio-row__title" }, option.title, option.tag ? h("span", { class: "tag-rec", text: option.tag }) : null, option.sub ? h("span", { class: "radio-row__sub", text: option.sub }) : null),
      h("span", { class: "radio-row__desc", text: option.desc }),
    ),
  );
  return { row, input };
}

function buildStrategyGroup(state, saving, toggleBuilder) {
  const entries = STRATEGY_OPTIONS.map((option) => ({ option, ...buildRadioRow(option, state.draft.strategy === option.value, saving) }));
  const group = h("div", { class: "radio-group" });
  const onChange = (value) => {
    if (state.draft.strategy === value) {
      return;
    }
    state.draft.strategy = value;
    store.savedAt = null;
    store.saveError = false;
    actions.renderSettings();
  };
  for (const entry of entries) {
    entry.input.addEventListener("change", () => onChange(entry.option.value));
    group.append(entry.row);
  }
  const routingRow = toggleBuilder(TOGGLE_FIELDS[0], state, saving);
  return h(
    "div",
    { class: "settings-group", role: "group", "aria-labelledby": "settings-group-strategy" },
    h("h3", { class: "settings-group__head", id: "settings-group-strategy", text: "분배 방식" }),
    group,
    h("div", { class: "settings-group__rows" }, routingRow),
  );
}

function buildToggleRow(field, state, saving) {
  const checked = Boolean(state.draft[field.key]);
  const input = h("input", { type: "checkbox", role: "switch", id: `setting-${field.key}`, class: "toggle__input", checked, disabled: saving });
  const stateLabel = h("span", { class: "toggle__state", text: checked ? "켜짐" : "꺼짐" });
  const control = h(
    "label",
    { class: "toggle", for: `setting-${field.key}` },
    input,
    h("span", { class: "toggle__track", "aria-hidden": "true" }, h("span", { class: "toggle__thumb" })),
    stateLabel,
  );
  const row = h(
    "div",
    { class: `settings-row toggle-row${checked ? " is-checked" : ""}` },
    h("div", {}, h("label", { class: "settings-row__label", for: `setting-${field.key}`, text: field.label }), h("div", { class: "settings-row__helper", text: field.helper })),
    control,
  );
  input.addEventListener("change", () => {
    store.draft[field.key] = input.checked;
    store.savedAt = null;
    store.saveError = false;
    row.classList.toggle("is-checked", input.checked);
    stateLabel.textContent = input.checked ? "켜짐" : "꺼짐";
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
  const errorText = store.settingsFieldErrors?.[field.key] ?? "";
  if (errorText) {
    input.classList.add("is-invalid");
    input.setAttribute("aria-invalid", "true");
  }
  const errorNode = h("div", { class: "num-field__error", id: `setting-${field.key}-error`, text: errorText, hidden: !errorText });
  const wrap = h(
    "div",
    { class: "num-wrap" },
    h("div", { class: "num-field" }, input, h("span", { class: "num-field__suffix", "aria-hidden": "true", text: field.suffix })),
    errorNode,
  );
  handlers.push({ field, input, errorNode });
  return h(
    "div",
    { class: "settings-row" },
    h("div", {}, h("label", { class: "settings-row__label", for: `setting-${field.key}`, text: field.label }), h("div", { class: "settings-row__helper", text: field.helper })),
    wrap,
  );
}

function paintFieldError(entry, message) {
  entry.errorNode.textContent = message;
  entry.errorNode.hidden = !message;
  entry.input.classList.toggle("is-invalid", Boolean(message));
  if (message) {
    entry.input.setAttribute("aria-invalid", "true");
  } else {
    entry.input.removeAttribute("aria-invalid");
  }
}

function paintFeedback(feedback, state) {
  if (store.saving) {
    clear(feedback);
    return;
  }
  if (state.dirty && state.valid) {
    feedback.className = "settings-feedback settings-feedback--warn";
    clear(feedback, "저장되지 않은 변경 사항");
    return;
  }
  if (!state.dirty && store.savedAt) {
    feedback.className = "settings-feedback settings-feedback--ok";
    clear(feedback, icon("check"), h("span", { text: `저장됨 · ${formatClock(store.savedAt)}` }));
    return;
  }
  feedback.className = "settings-feedback";
  clear(feedback);
}

function createUiRefs(fields, saveButton, resetButton, feedback, advancedStatus, panel) {
  const refs = { fields, saveButton, resetButton, feedback, advancedStatus, panel };
  actions.updateSettingsUi = () => {
    const state = draftState();
    store.settingsDirty = state.dirty;
    store.settingsInvalid = !state.valid;
    refs.saveButton.disabled = store.saving || !state.dirty || !state.valid;
    refs.resetButton.classList.toggle("is-placeholder", !state.differs);
    refs.resetButton.disabled = store.saving;
    refs.advancedStatus.textContent = state.differs ? "사용자 지정 적용 중" : "기본값 사용 중";
    refs.advancedStatus.classList.toggle("is-custom", state.differs);
    paintFeedback(refs.feedback, state);
    actions.updateTabDot();
  };
  return refs;
}

function rowsForGroup(groupKey) {
  return NUMBER_FIELDS.filter((field) => field.group === groupKey);
}

function buildOptimizeRows(state, saving, fields) {
  return [
    buildToggleRow(TOGGLE_FIELDS[1], state, saving),
    buildNumberRow(rowsForGroup("optimize")[0], state, saving, fields),
    buildToggleRow(TOGGLE_FIELDS[2], state, saving),
    buildNumberRow(rowsForGroup("optimize")[1], state, saving, fields),
  ];
}

function buildAdvancedSection(state, saving, fields) {
  const toggleBuilder = (field, currentState, busy) => buildToggleRow(field, currentState, busy);
  const strategyGroup = buildStrategyGroup(state, saving, toggleBuilder);
  const protectionRows = rowsForGroup("protect").map((field) => buildNumberRow(field, state, saving, fields));
  const optimizeRows = buildOptimizeRows(state, saving, fields);
  const refreshRow = buildNumberRow(rowsForGroup("refresh")[0], state, saving, fields);
  const statusNode = h("span", {
    class: `settings-advanced__status${state.differs ? " is-custom" : ""}`,
    text: state.differs ? "사용자 지정 적용 중" : "기본값 사용 중",
  });
  const isOpen = store.settingsAdvancedOpen === null ? state.differs : Boolean(store.settingsAdvancedOpen);
  const details = h(
    "details",
    { class: "settings-advanced", open: isOpen },
    h(
      "summary",
      { class: "settings-advanced__summary" },
      h("span", { class: "settings-advanced__title" }, icon("chevron-right", 14), h("span", { text: "고급 설정" })),
      statusNode,
    ),
    h(
      "div",
      { class: "settings-advanced__body" },
      strategyGroup,
      h("div", { class: "settings-group", role: "group", "aria-labelledby": "settings-group-protect" }, h("h3", { class: "settings-group__head", id: "settings-group-protect", text: "보호 및 제한" }), h("div", { class: "settings-group__rows" }, protectionRows)),
      h("div", { class: "settings-group", role: "group", "aria-labelledby": "settings-group-optimize" }, h("h3", { class: "settings-group__head", id: "settings-group-optimize", text: "호출 최적화" }), h("div", { class: "settings-group__rows" }, optimizeRows)),
      h("div", { class: "settings-group", role: "group", "aria-labelledby": "settings-group-refresh" }, h("h3", { class: "settings-group__head", id: "settings-group-refresh", text: "자동 갱신" }), h("div", { class: "settings-group__rows" }, refreshRow)),
    ),
  );
  details.addEventListener("toggle", () => {
    store.settingsAdvancedOpen = details.open;
  });
  return { details, statusNode };
}

function buildPanelDom(state, saving, fields) {
  const autoHero = buildAutoHeroCard(state, saving);
  const advanced = buildAdvancedSection(state, saving, fields);
  const resetButton = makeButton({ variant: "ghost", label: "기본값으로 되돌리기", onClick: () => actions.resetSettingsDraft(), className: "settings-reset" });
  resetButton.classList.toggle("is-placeholder", !state.differs);
  resetButton.disabled = saving;
  const feedback = h("span", { class: "settings-feedback", role: "status", "aria-live": "polite" });
  const saveButton = makeButton({ variant: "primary", label: "변경 사항 저장", onClick: () => actions.saveSettings(), className: "settings-save" });
  saveButton.disabled = saving || !state.dirty || !state.valid;
  if (saving) {
    setBusy(saveButton, true, "저장 중…", null, "변경 사항 저장");
  }
  const bannerSlot = h("div", { class: "settings-banner" });
  if (store.saveError) {
    bannerSlot.append(buildBanner({ kind: "error", text: "설정을 저장하지 못했습니다. 잠시 후 다시 시도하세요.", actionLabel: "다시 시도", onAction: () => actions.saveSettings() }));
  }
  const panel = h(
    "div",
    { class: "settings-panel" },
    autoHero,
    advanced.details,
    bannerSlot,
    h("div", { class: "settings-footer" }, resetButton, h("div", { class: "settings-footer__end" }, feedback, saveButton)),
  );
  if (saving) {
    panel.setAttribute("aria-busy", "true");
  }
  return { panel, resetButton, feedback, saveButton, advancedStatus: advanced.statusNode };
}

function wireFieldEvents(fields) {
  for (const entry of fields) {
    entry.input.addEventListener("input", () => {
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
      const message = validateSettingsField(entry.field, entry.input.value);
      store.settingsFieldErrors = { ...(store.settingsFieldErrors ?? {}), [entry.field.key]: message };
      paintFieldError(entry, message);
      actions.updateSettingsUi();
    });
  }
}

export function renderSettings() {
  const slot = document.getElementById("settings-slot");
  if (!slot) {
    return;
  }
  if (!store.settingsLoaded) {
    store.settingsDirty = false;
    actions.updateTabDot();
    if (store.settingsError) {
      clear(
        slot,
        h(
          "div",
          { class: "settings-panel" },
          emptyBlock({
            title: "설정을 불러오지 못했습니다",
            body: "게이트웨이 연결을 확인한 뒤 다시 시도하세요.",
            actionLabel: "다시 불러오기",
            onAction: () => actions.reloadSettings(),
            iconName: "alert",
          }),
        ),
      );
      return;
    }
    clear(slot, buildSkeleton());
    return;
  }
  if (!store.draft) {
    store.draft = draftFromSettings(store.settings);
  }
  const state = draftState();
  const saving = Boolean(store.saving);
  const fields = [];
  const { panel, resetButton, feedback, saveButton, advancedStatus } = buildPanelDom(state, saving, fields);
  clear(slot, panel);
  createUiRefs(fields, saveButton, resetButton, feedback, advancedStatus, panel);
  wireFieldEvents(fields);
  store.settingsDirty = state.dirty;
  store.settingsInvalid = !state.valid;
  paintFeedback(feedback, state);
  actions.updateTabDot();
}
