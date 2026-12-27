import { h, sk, buildBanner, makeButton, setBusy, clear } from "./dom.js";
import { icon, spinner } from "./icons.js";
import { buildModalHeader, progressSegments } from "./modal.js";
import { copyButton } from "./copy.js";
import { formatElapsed } from "./format.js";
import * as api from "./api.js";

const STEP2_EYEBROW = "2 / 3 · Google 로그인";
const STEP2_TITLE = "브라우저에서 로그인을 마쳐 주세요";
const CODE_REJECTED = "코드를 확인하지 못했습니다. 새 코드를 받거나 새 URL로 다시 시도하세요.";
const TRANSPORT_ERROR = "게이트웨이에 연결할 수 없습니다. 잠시 후 다시 시도하세요.";

export function stopTimer(ctl) {
  if (ctl.state.timerId !== null) {
    clearInterval(ctl.state.timerId);
    ctl.state.timerId = null;
  }
}

export function sessionExpired(session, elapsedSeconds) {
  const stamp = session && typeof session.expiresAt === "string" ? Date.parse(session.expiresAt) : Number.NaN;
  if (Number.isFinite(stamp)) {
    return Date.now() >= stamp;
  }
  return elapsedSeconds >= 600;
}

export function startTimer(ctl) {
  stopTimer(ctl);
  const state = ctl.state;
  if (!state.session) {
    return;
  }
  state.timerId = setInterval(() => {
    if (!state.session) {
      stopTimer(ctl);
      return;
    }
    state.elapsed = Math.max(0, Math.floor((Date.now() - state.session.startedAt) / 1000));
    if (state.verifying || state.urlLoading || state.expired) {
      return;
    }
    if (sessionExpired(state.session, state.elapsed)) {
      stopTimer(ctl);
      state.expired = true;
      ctl.render();
      return;
    }
    if (state.timerNode && state.timerNode.isConnected) {
      state.timerNode.textContent = `경과 ${formatElapsed(state.elapsed)}`;
    }
  }, 1000);
}

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function buildUrlSection(ctl) {
  const state = ctl.state;
  const session = state.session;
  const pending = state.urlLoading || !session.loginUrl;
  const labelRow = h("div", { class: "field__label-row" }, h("span", { class: "field__label", text: "공식 로그인 주소" }));
  if (!pending && !state.expired && isHttpsUrl(session.loginUrl)) {
    labelRow.append(h("a", { class: "login-link", href: session.loginUrl, target: "_blank", rel: "noopener noreferrer" }, "브라우저에서 열기", icon("external-link")));
  }
  const field = h("div", { class: `url-field${state.expired ? " is-disabled" : ""}` });
  if (pending) {
    field.append(sk(220, 12));
  } else {
    field.append(h("span", { class: "url-field__text", text: session.loginUrl }));
  }
  const row = h("div", { class: "url-row" }, field);
  if (state.expired) {
    row.append(makeButton({ variant: "secondary", label: "새 URL 받기", onClick: () => requestNewUrl(ctl, true), className: "copy-btn" }));
  } else if (pending) {
    row.append(h("button", { type: "button", class: "btn btn--secondary copy-btn", disabled: true, "aria-busy": "true" }, spinner(), h("span", { class: "btn__label", text: "준비 중…" })));
  } else {
    row.append(copyButton({ label: "URL 복사", getText: () => state.session.loginUrl, className: "copy-btn" }));
  }
  return h("div", {}, labelRow, row);
}

function buildWaitingRow(ctl) {
  const state = ctl.state;
  if (state.urlLoading || state.urlError) {
    state.timerNode = null;
    return null;
  }
  if (state.expired) {
    state.timerNode = null;
    return h(
      "div",
      { class: "waiting-row" },
      h("div", { class: "waiting-row__left" }, icon("alert"), h("span", { text: "로그인 시간이 만료되었습니다" })),
    );
  }
  const label = state.verifying ? "인증 확인 중" : "브라우저 로그인 대기 중";
  const timer = state.verifying ? null : h("span", { class: "waiting-row__timer", text: `경과 ${formatElapsed(state.elapsed)}` });
  state.timerNode = timer;
  return h("div", { class: "waiting-row" }, h("div", { class: "waiting-row__left" }, spinner(), h("span", { text: label })), timer);
}

function buildCodeSection(ctl, disabled) {
  const state = ctl.state;
  const textarea = h("textarea", {
    class: `textarea${state.codeError ? " is-invalid" : ""}`,
    id: "login-code",
    rows: "2",
    spellcheck: "false",
    autocomplete: "off",
    placeholder: "Google이 표시한 코드를 붙여 넣으세요",
    disabled,
    "aria-describedby": "login-code-error",
  });
  textarea.value = state.code;
  if (state.codeError) {
    textarea.setAttribute("aria-invalid", "true");
  }
  const errorNode = h("div", { class: "field__error", id: "login-code-error", hidden: !state.codeError });
  if (state.codeError) {
    errorNode.append(h("span", { text: state.codeError }));
    if (state.codeRejected) {
      errorNode.append(h("button", { type: "button", class: "text-link", text: "새 URL 받기", onClick: () => requestNewUrl(ctl, false) }));
      errorNode.lastChild.style.marginLeft = "6px";
    }
  }
  textarea.addEventListener("input", () => {
    state.code = textarea.value;
    if (state.codeError) {
      state.codeError = null;
      state.codeRejected = false;
      textarea.classList.remove("is-invalid");
      textarea.removeAttribute("aria-invalid");
      errorNode.hidden = true;
      errorNode.replaceChildren();
    }
  });
  return h(
    "div",
    { class: "code-section" },
    h("div", { class: "field__label-row" }, h("label", { class: "field__label", for: "login-code", text: "인증 코드" })),
    textarea,
    h("div", { class: "field__helper", text: "붙여 넣은 코드의 앞뒤 공백은 자동으로 제거됩니다." }),
    errorNode,
  );
}

function buildFooter(ctl) {
  const state = ctl.state;
  const busy = state.verifying || state.urlLoading;
  const cancel = makeButton({ variant: "ghost", label: "취소", onClick: () => ctl.cancel() });
  cancel.disabled = busy;
  const submit = makeButton({ variant: "primary", label: "인증 완료" });
  submit.type = "submit";
  if (state.verifying) {
    setBusy(submit, true, "인증 중…", null, "인증 완료");
  } else if (state.urlLoading) {
    setBusy(submit, true, "준비 중…", null, "인증 완료");
  } else if (state.expired || state.urlError) {
    submit.disabled = true;
  }
  return h("div", { class: "modal__footer" }, cancel, submit);
}

export function buildStep2(ctl) {
  const state = ctl.state;
  const { header, closeButton } = buildModalHeader({
    eyebrow: STEP2_EYEBROW,
    titleId: "add-account-title",
    title: STEP2_TITLE,
    onClose: () => ctl.cancel(),
    segments: progressSegments(1, 1),
  });
  closeButton.disabled = state.verifying || state.urlLoading;
  const disabled = state.expired || state.urlError || state.urlLoading || state.verifying;
  const body = h("div", { class: "modal__body" }, h("div", { class: "step-fade" }, h("p", { class: "modal__intro", text: "공식 Google 로그인 주소를 열고, 인증 후 표시되는 코드를 붙여 넣으세요." })));
  const content = body.firstChild;
  if (state.urlError) {
    content.append(buildBanner({ kind: "error", text: "로그인 주소를 만들지 못했습니다.", actionLabel: "다시 시도", onAction: () => requestNewUrl(ctl, true) }));
    content.append(h("div", { style: { height: "16px" } }));
  } else {
    content.append(buildUrlSection(ctl));
    const waiting = buildWaitingRow(ctl);
    if (waiting) {
      content.append(waiting);
    }
  }
  content.append(buildCodeSection(ctl, disabled));
  if (state.verifyError) {
    content.append(h("div", { class: "modal__banner" }, buildBanner({ kind: "error", text: state.verifyError })));
  }
  return { header, body, footer: buildFooter(ctl), closeButton };
}

export function focusStep2(ctl) {
  const state = ctl.state;
  const dialog = ctl.layer.dialog;
  const textarea = dialog.querySelector("#login-code");
  if ((state.codeError || state.verifyError) && textarea && !textarea.disabled) {
    textarea.focus();
    return;
  }
  if (state.expired) {
    const retry = dialog.querySelector(".url-row .btn");
    if (retry) {
      retry.focus();
      return;
    }
  }
  if (state.urlError) {
    const action = dialog.querySelector(".banner__action");
    if (action) {
      action.focus();
      return;
    }
  }
  dialog.focus();
}

function makeSession(data, fallbackAlias, proxyUrl) {
  return {
    sessionId: data.sessionId,
    alias: typeof data.alias === "string" && data.alias.length > 0 ? data.alias : fallbackAlias,
    proxyUrl: proxyUrl || "",
    loginUrl: typeof data.loginUrl === "string" ? data.loginUrl : "",
    expiresAt: typeof data.expiresAt === "string" ? data.expiresAt : null,
    startedAt: Date.now(),
  };
}

export async function requestNewUrl(ctl, fromExpired) {
  const state = ctl.state;
  if (state.urlLoading || state.verifying || !state.session) {
    return;
  }
  const { alias, proxyUrl, sessionId: previousId } = state.session;
  state.urlLoading = true;
  state.urlError = false;
  state.expired = false;
  state.codeError = null;
  state.codeRejected = false;
  state.verifyError = null;
  state.elapsed = 0;
  stopTimer(ctl);
  ctl.render();
  const result = await api.startLogin(alias, proxyUrl || undefined);
  state.urlLoading = false;
  if (!result.ok || !result.data.ok || typeof result.data.sessionId !== "string") {
    state.urlError = true;
    if (result.status === 0) {
      ctl.actions.markOffline();
    }
    ctl.render();
    return;
  }
  void api.cancelLogin(previousId);
  state.session = makeSession(result.data, alias, proxyUrl);
  state.code = "";
  state.expired = false;
  state.elapsed = 0;
  ctl.render();
  startTimer(ctl);
}

function rejectInline(ctl) {
  const state = ctl.state;
  state.codeError = CODE_REJECTED;
  state.codeRejected = true;
  startTimer(ctl);
  ctl.render();
}

function classifyLoginFailure(code, rawError) {
  const text = typeof rawError === "string" ? rawError : "";
  if (/block|tos|violation|suspicious|unusual/i.test(text)) {
    return "blocked";
  }
  if (code === "not_signed_in") {
    return "unknown";
  }
  if (/access_denied|user denied|denied by google|login denied|callback failed/i.test(text)) {
    return "denied";
  }
  return "inline";
}

export async function submitCode(ctl) {
  const state = ctl.state;
  if (state.verifying || state.expired || state.urlLoading || state.urlError || !state.session) {
    return;
  }
  const code = state.code.trim();
  if (code.length === 0) {
    state.codeError = "인증 코드를 입력하세요.";
    state.codeRejected = false;
    ctl.render();
    return;
  }
  state.verifying = true;
  state.codeError = null;
  state.codeRejected = false;
  state.verifyError = null;
  stopTimer(ctl);
  ctl.render();
  const result = await api.submitLoginCode(state.session.sessionId, code);
  state.verifying = false;
  if (result.ok && result.data.ok && result.data.account) {
    ctl.finishLogin(result.data);
    return;
  }
  if (result.status === 0) {
    state.verifyError = TRANSPORT_ERROR;
    startTimer(ctl);
    ctl.render();
    return;
  }
  const codeName = result.data.code;
  const alias = state.session.alias;
  if (codeName === "expired" || codeName === "cancelled") {
    state.step = 3;
    state.result = { kind: "error", errorType: "expired", alias, proxyUrl: state.session.proxyUrl };
    ctl.render();
    return;
  }
  if (codeName === "alias_taken") {
    ctl.revertToDuplicateAlias();
    return;
  }
  if (codeName === "login_failed" || codeName === "not_signed_in") {
    const outcome = classifyLoginFailure(codeName, result.data.error);
    if (outcome === "inline") {
      rejectInline(ctl);
      return;
    }
    state.step = 3;
    state.result = { kind: "error", errorType: outcome, alias, proxyUrl: state.session.proxyUrl };
    ctl.render();
    return;
  }
  if (codeName === "invalid_code") {
    rejectInline(ctl);
    return;
  }
  state.step = 3;
  state.result = { kind: "error", errorType: "unknown", alias, proxyUrl: state.session.proxyUrl };
  ctl.render();
}
