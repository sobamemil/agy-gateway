import { h, buildBanner, makeButton, setBusy, clear } from "./dom.js";
import { createModalLayer, buildModalHeader, progressSegments } from "./modal.js";
import { validateAliasInput, validateProxyInput } from "./format.js";
import * as api from "./api.js";
import { actions } from "./state.js";
import { buildStep2, focusStep2, startTimer, stopTimer, submitCode } from "./modal-add-step2.js";
import { buildStep3, retryNewSession, retryQuota } from "./modal-add-step3.js";

const ALIAS_TAKEN = "이미 사용 중인 표시 이름입니다. 다른 이름을 입력하세요.";
const PROXY_ERROR = "올바른 프록시 주소를 입력하세요. 예: http://host:port";
const NETWORK_ERROR = "게이트웨이에 연결할 수 없습니다. 이 Mac에서 게이트웨이가 실행 중인지 확인한 뒤 다시 시도하세요.";
const PREPARE_ERROR = "계정을 준비하지 못했습니다. 잠시 후 다시 시도하세요.";

function createState() {
  return {
    step: 1,
    alias: "",
    proxy: "",
    fieldErrors: { alias: "", proxy: "" },
    errorKind: null,
    busy: false,
    focusField: "alias",
    session: null,
    timerId: null,
    timerNode: null,
    elapsed: 0,
    code: "",
    codeError: null,
    codeRejected: false,
    verifyError: null,
    verifying: false,
    expired: false,
    urlLoading: false,
    urlError: false,
    result: null,
    quotaRetrying: false,
    quotaRetryError: null,
    newSessionError: false,
    newSessionBanner: null,
    pendingAliases: [],
    layer: null,
  };
}

function formBannerMessage(state) {
  if (state.errorKind === "network") {
    return NETWORK_ERROR;
  }
  if (state.errorKind === "prepare") {
    return PREPARE_ERROR;
  }
  return null;
}

function setFieldError(input, errorNode, message) {
  errorNode.textContent = message;
  errorNode.hidden = !message;
  input.classList.toggle("is-invalid", Boolean(message));
  if (message) {
    input.setAttribute("aria-invalid", "true");
  } else {
    input.removeAttribute("aria-invalid");
  }
}

function buildTextField({ id, label, control, helper, errorText, counter = null }) {
  const errorNode = h("div", { class: "field__error", id: `${id}-error`, text: errorText, hidden: !errorText });
  control.setAttribute("aria-describedby", `${id}-error`);
  if (errorText) {
    control.setAttribute("aria-invalid", "true");
    control.classList.add("is-invalid");
  }
  const labelRow = h("div", { class: "field__label-row" }, h("label", { class: "field__label", for: id, text: label }), counter);
  return { wrap: h("div", { class: "field" }, labelRow, control, h("div", { class: "field__helper", text: helper }), errorNode), errorNode };
}

function buildStep1Fields(ctl, aliasInput, proxyInput, counter) {
  const state = ctl.state;
  const aliasField = buildTextField({ id: "add-alias", label: "표시 이름", control: aliasInput, helper: "목록과 호출 로그에 표시됩니다.", errorText: state.fieldErrors.alias, counter });
  const proxyField = buildTextField({
    id: "add-proxy",
    label: "HTTPS 프록시 (선택)",
    control: proxyInput,
    helper: "지정하면 이 계정의 로그인과 호출에만 사용됩니다. http, https, socks5, socks5h를 지원합니다.",
    errorText: state.fieldErrors.proxy,
  });
  aliasInput.addEventListener("input", () => {
    state.alias = aliasInput.value;
    counter.textContent = `${[...aliasInput.value].length} / 40`;
    if (state.fieldErrors.alias) {
      state.fieldErrors.alias = "";
      setFieldError(aliasInput, aliasField.errorNode, "");
    }
  });
  proxyInput.addEventListener("input", () => {
    state.proxy = proxyInput.value;
    if (state.fieldErrors.proxy) {
      state.fieldErrors.proxy = "";
      setFieldError(proxyInput, proxyField.errorNode, "");
    }
  });
  return [aliasField.wrap, proxyField.wrap];
}

function buildStep1(ctl) {
  const state = ctl.state;
  const { header, closeButton } = buildModalHeader({
    eyebrow: "1 / 3 · 계정 정보",
    titleId: "add-account-title",
    title: "새 계정 추가",
    onClose: () => ctl.cancel(),
    segments: progressSegments(0, 0),
  });
  closeButton.disabled = state.busy;
  const aliasInput = h("input", { class: "input", id: "add-alias", name: "alias", type: "text", value: state.alias, maxlength: "40", autocomplete: "off", spellcheck: "false", placeholder: "예: work-main", disabled: state.busy });
  const proxyInput = h("input", { class: "input", id: "add-proxy", name: "proxy", type: "text", value: state.proxy, autocomplete: "off", spellcheck: "false", placeholder: "http://host:port", disabled: state.busy });
  const counter = h("span", { class: "field__counter", text: `${[...state.alias].length} / 40` });
  const fields = buildStep1Fields(ctl, aliasInput, proxyInput, counter);
  const callout = buildBanner({ kind: "info", lead: "시크릿 창에서 로그인하면 쿠키 교차 오염을 막을 수 있습니다", text: " 로그인을 마친 뒤 시크릿 창을 닫아도 계정은 유지됩니다." });
  callout.classList.add("callout");
  const content = h("div", { class: "step-fade" }, h("p", { class: "modal__intro", text: "표시 이름과 필요하면 프록시를 지정한 뒤 Google 로그인을 시작합니다." }), fields, callout);
  const bannerText = formBannerMessage(state);
  if (bannerText) {
    content.append(h("div", { class: "modal__banner" }, buildBanner({ kind: "error", text: bannerText })));
  }
  const cancel = makeButton({ variant: "ghost", label: "취소", onClick: () => ctl.cancel(), className: "btn--lg" });
  cancel.disabled = state.busy;
  const submit = makeButton({ variant: "primary", label: "로그인 시작" });
  submit.type = "submit";
  if (state.busy) {
    setBusy(submit, true, "준비 중…", null, "로그인 시작");
  }
  return { header, body: h("div", { class: "modal__body" }, content), footer: h("div", { class: "modal__footer" }, cancel, submit), closeButton, aliasInput, proxyInput };
}

function newSessionState(session) {
  return {
    session,
    elapsed: 0,
    code: "",
    codeError: null,
    codeRejected: false,
    verifyError: null,
    expired: false,
    urlError: false,
    urlLoading: false,
  };
}

async function submitStep1(ctl) {
  const state = ctl.state;
  if (state.busy) {
    return;
  }
  const aliasResult = validateAliasInput(state.alias);
  const proxyResult = validateProxyInput(state.proxy);
  state.fieldErrors.alias = aliasResult.ok ? "" : aliasResult.message;
  state.fieldErrors.proxy = proxyResult.ok ? "" : PROXY_ERROR;
  if (!aliasResult.ok || !proxyResult.ok) {
    state.focusField = aliasResult.ok ? "proxy" : "alias";
    ctl.render();
    return;
  }
  state.busy = true;
  state.errorKind = null;
  ctl.render();
  const result = await api.startLogin(aliasResult.value, proxyResult.value ?? undefined);
  state.busy = false;
  if (result.ok && result.data.ok && typeof result.data.sessionId === "string") {
    const session = {
      sessionId: result.data.sessionId,
      alias: typeof result.data.alias === "string" ? result.data.alias : aliasResult.value,
      proxyUrl: proxyResult.value ?? "",
      loginUrl: typeof result.data.loginUrl === "string" ? result.data.loginUrl : "",
      expiresAt: typeof result.data.expiresAt === "string" ? result.data.expiresAt : null,
      startedAt: Date.now(),
    };
    Object.assign(state, newSessionState(session));
    state.step = 2;
    state.fieldErrors = { alias: "", proxy: "" };
    ctl.render();
    ctl.startTimer();
    return;
  }
  if (result.status === 0) {
    state.errorKind = "network";
  } else if (result.data.code === "alias_taken" || result.data.code === "invalid_alias") {
    state.fieldErrors.alias = ALIAS_TAKEN;
    state.focusField = "alias";
  } else if (result.data.code === "invalid_proxy") {
    state.fieldErrors.proxy = PROXY_ERROR;
    state.focusField = "proxy";
  } else {
    state.errorKind = "prepare";
  }
  ctl.render();
}

function isBlockingBusy(state) {
  if (state.step === 1 && state.busy) {
    return true;
  }
  if (state.step === 2 && (state.verifying || state.urlLoading)) {
    return true;
  }
  return state.step === 3 && state.busy;
}

function renderNow(ctl) {
  const state = ctl.state;
  let parts;
  let focusKind = "dialog";
  if (state.step === 1) {
    parts = buildStep1(ctl);
    focusKind = "step1";
  } else if (state.step === 2) {
    parts = buildStep2(ctl);
    focusKind = "step2";
  } else {
    parts = buildStep3(ctl);
  }
  clear(ctl.layer.dialog, parts.header, parts.body, parts.footer);
  if (focusKind === "step1") {
    const target = state.focusField === "proxy" ? parts.proxyInput : parts.aliasInput;
    state.focusField = null;
    target.focus();
  } else if (focusKind === "step2") {
    focusStep2(ctl);
  } else {
    ctl.layer.dialog.focus();
  }
}

function submitCurrent(ctl) {
  const state = ctl.state;
  if (state.step === 1) {
    void submitStep1(ctl);
  } else if (state.step === 2) {
    void submitCode(ctl);
  } else if (state.result && state.result.kind === "success") {
    ctl.closeAndRefresh();
  } else if (state.result && state.result.kind === "partial") {
    void retryQuota(ctl);
  } else if (state.result) {
    void retryNewSession(ctl);
  }
}

function finishLogin(ctl, data) {
  const state = ctl.state;
  ctl.stopTimer();
  const alias = data.account?.alias ?? state.session?.alias ?? state.alias;
  const proxyUrl = state.session?.proxyUrl ?? "";
  state.step = 3;
  if (data.usageWarning) {
    state.result = { kind: "partial", alias, account: data.account, usageWarning: data.usageWarning, proxyUrl };
  } else {
    state.result = { kind: "success", alias, account: data.account, captionNote: null, proxyUrl };
  }
  ctl.render();
}

function revertToDuplicateAlias(ctl) {
  const state = ctl.state;
  ctl.stopTimer();
  state.session = null;
  state.step = 1;
  state.busy = false;
  state.fieldErrors = { alias: ALIAS_TAKEN, proxy: "" };
  state.focusField = "alias";
  state.result = null;
  ctl.render();
}

function flushPending(ctl) {
  const state = ctl.state;
  if (state.pendingAliases.length === 0) {
    return;
  }
  const alias = state.pendingAliases[state.pendingAliases.length - 1];
  state.pendingAliases = [];
  actions.afterAccountAdded(alias);
}

function rememberAdded(ctl) {
  const state = ctl.state;
  if (state.result && (state.result.kind === "success" || state.result.kind === "partial")) {
    state.pendingAliases.push(state.result.alias);
  }
}

function closeAndRefresh(ctl) {
  const state = ctl.state;
  ctl.stopTimer();
  rememberAdded(ctl);
  const hasPending = state.pendingAliases.length > 0;
  ctl.layer.destroy();
  if (hasPending) {
    flushPending(ctl);
  }
}

function resetToStep1(ctl) {
  const state = ctl.state;
  rememberAdded(ctl);
  ctl.stopTimer();
  const fresh = createState();
  fresh.layer = ctl.layer;
  fresh.pendingAliases = state.pendingAliases;
  Object.assign(state, fresh);
  ctl.render();
}

function cancelAdd(ctl) {
  const state = ctl.state;
  if (isBlockingBusy(state)) {
    return;
  }
  if (state.step === 2 && state.session) {
    ctl.stopTimer();
    const sessionId = state.session.sessionId;
    state.session = null;
    void api.cancelLogin(sessionId);
    ctl.layer.destroy();
    flushPending(ctl);
    return;
  }
  if (state.step === 3 && state.result && (state.result.kind === "success" || state.result.kind === "partial")) {
    closeAndRefresh(ctl);
    return;
  }
  ctl.stopTimer();
  ctl.layer.destroy();
  flushPending(ctl);
}

function createController(state, layer) {
  const ctl = { state, layer, actions };
  ctl.startTimer = () => startTimer(ctl);
  ctl.stopTimer = () => stopTimer(ctl);
  ctl.render = () => renderNow(ctl);
  ctl.submitCurrent = () => submitCurrent(ctl);
  ctl.finishLogin = (data) => finishLogin(ctl, data);
  ctl.revertToDuplicateAlias = () => revertToDuplicateAlias(ctl);
  ctl.closeAndRefresh = () => closeAndRefresh(ctl);
  ctl.resetToStep1 = () => resetToStep1(ctl);
  ctl.cancel = () => cancelAdd(ctl);
  return ctl;
}

/** Open the 3-step add-account modal at a clean step 1. */
export function openAddModal(trigger = null) {
  const state = createState();
  const layer = createModalLayer({ labelledBy: "add-account-title", tag: "form", returnFocus: trigger, onSubmit: () => ctl.submitCurrent() });
  state.layer = layer;
  const ctl = createController(state, layer);
  layer.setEscape(() => ctl.cancel());
  ctl.render();
}
