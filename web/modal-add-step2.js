import { h, sk, buildBanner, makeButton, setBusy, clear } from "./dom.js";
import { icon, spinner } from "./icons.js";
import { buildModalHeader, progressSegments } from "./modal.js";
import { copyButton } from "./copy.js";
import { formatElapsed } from "./format.js";
import * as api from "./api.js";
import { t } from "./i18n.js";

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
      state.timerNode.textContent = t("add.elapsed", { time: formatElapsed(state.elapsed) });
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
  const labelRow = h("div", { class: "field__label-row" }, h("span", { class: "field__label", text: t("add.loginUrlLabel") }));
  if (!pending && !state.expired && isHttpsUrl(session.loginUrl)) {
    labelRow.append(h("a", { class: "login-link", href: session.loginUrl, target: "_blank", rel: "noopener noreferrer" }, t("add.openBrowser"), icon("external-link")));
  }
  const field = h("div", { class: `url-field${state.expired ? " is-disabled" : ""}` });
  if (pending) {
    field.append(sk(220, 12));
  } else {
    field.append(h("span", { class: "url-field__text", text: session.loginUrl }));
  }
  const row = h("div", { class: "url-row" }, field);
  if (state.expired) {
    row.append(makeButton({ variant: "secondary", label: t("add.newUrl"), onClick: () => requestNewUrl(ctl, true), className: "copy-btn" }));
  } else if (pending) {
    row.append(h("button", { type: "button", class: "btn btn--secondary copy-btn", disabled: true, "aria-busy": "true" }, spinner(), h("span", { class: "btn__label", text: t("common.preparing") })));
  } else {
    row.append(copyButton({ label: t("add.copyUrl"), getText: () => state.session.loginUrl, className: "copy-btn" }));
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
      h("div", { class: "waiting-row__left" }, icon("alert"), h("span", { text: t("add.expired") })),
      state.planPrompt
        ? makeButton({ variant: "secondary", label: t("add.newUrl"), onClick: () => requestNewUrl(ctl, true), className: "copy-btn" })
        : null,
    );
  }
  const label = state.verifying
    ? t("add.verifying")
    : state.planPrompt
      ? t("add.planWaiting")
      : t("add.waiting");
  const timer = state.verifying ? null : h("span", { class: "waiting-row__timer", text: t("add.elapsed", { time: formatElapsed(state.elapsed) }) });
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
    placeholder: t("add.codePlaceholder"),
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
      errorNode.append(h("button", { type: "button", class: "text-link", text: t("add.newUrl"), onClick: () => requestNewUrl(ctl, false) }));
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
    h("div", { class: "field__label-row" }, h("label", { class: "field__label", for: "login-code", text: t("add.codeLabel") })),
    textarea,
    h("div", { class: "field__helper", text: t("add.codeHelper") }),
    errorNode,
  );
}

function buildPlanSection(ctl, disabled) {
  const state = ctl.state;
  const prompt = state.planPrompt;
  const group = h("div", { class: "radio-group plan-group", role: "radiogroup", "aria-label": t("add.planLabel") });
  const options = Array.isArray(prompt?.options) ? prompt.options : [];
  for (const option of options) {
    const selected = state.selectedPlanIndex === option.index;
    const input = h("input", {
      type: "radio",
      name: "login-plan",
      value: String(option.index),
      checked: selected,
      disabled,
    });
    input.addEventListener("change", () => {
      if (!input.checked) {
        return;
      }
      state.selectedPlanIndex = option.index;
      state.planError = null;
      ctl.render();
    });
    const row = h(
      "label",
      { class: `radio-row${selected ? " is-selected" : ""}` },
      input,
      h("span", { class: "radio-mark", "aria-hidden": "true" }),
      h(
        "span",
        { class: "radio-row__body" },
        h(
          "span",
          { class: "radio-row__title" },
          h("span", { class: "plan-option__num", text: `${option.index}.` }),
          h("span", { text: option.label }),
        ),
      ),
    );
    group.append(row);
  }
  const errorNode = h("div", { class: "field__error", id: "login-plan-error", text: state.planError ?? "", hidden: !state.planError });
  return h(
    "div",
    { class: "code-section" },
    h(
      "div",
      { class: "field__label-row" },
      h("span", { class: "field__label", text: t("add.planLabel") }),
      prompt?.header ? h("span", { class: "field__counter", text: prompt.header }) : null,
    ),
    group,
    h("div", { class: "field__helper", text: t("add.planHelper") }),
    errorNode,
  );
}

function buildFooter(ctl) {
  const state = ctl.state;
  const busy = state.verifying || state.urlLoading;
  const submitLabel = state.planPrompt ? t("add.planConfirm") : t("add.completeAuth");
  const cancel = makeButton({ variant: "ghost", label: t("common.cancel"), onClick: () => ctl.cancel() });
  cancel.disabled = busy;
  const submit = makeButton({ variant: "primary", label: submitLabel });
  submit.type = "submit";
  if (state.verifying) {
    setBusy(submit, true, t("add.verifyingBtn"), null, submitLabel);
  } else if (state.urlLoading) {
    setBusy(submit, true, t("common.preparing"), null, submitLabel);
  } else if (state.expired || state.urlError) {
    submit.disabled = true;
  }
  return h("div", { class: "modal__footer" }, cancel, submit);
}

export function buildStep2(ctl) {
  const state = ctl.state;
  const selectingPlan = Boolean(state.planPrompt);
  const { header, closeButton } = buildModalHeader({
    eyebrow: t("add.step2Eyebrow"),
    titleId: "add-account-title",
    title: selectingPlan ? t("add.planTitle") : t("add.step2Title"),
    onClose: () => ctl.cancel(),
    segments: progressSegments(1, 1),
  });
  closeButton.disabled = state.verifying || state.urlLoading;
  const disabled = state.expired || state.urlError || state.urlLoading || state.verifying;
  const body = h(
    "div",
    { class: "modal__body" },
    h("div", { class: "step-fade" }, h("p", { class: "modal__intro", text: selectingPlan ? t("add.planIntro") : t("add.step2Intro") })),
  );
  const content = body.firstChild;
  if (selectingPlan) {
    const waiting = buildWaitingRow(ctl);
    if (waiting) {
      content.append(waiting);
    }
    content.append(buildPlanSection(ctl, disabled));
  } else if (state.urlError) {
    content.append(buildBanner({ kind: "error", text: t("add.urlError"), actionLabel: t("common.retry"), onAction: () => requestNewUrl(ctl, true) }));
    content.append(h("div", { style: { height: "16px" } }));
    content.append(buildCodeSection(ctl, disabled));
  } else {
    content.append(buildUrlSection(ctl));
    const waiting = buildWaitingRow(ctl);
    if (waiting) {
      content.append(waiting);
    }
    content.append(buildCodeSection(ctl, disabled));
  }
  if (state.verifyError) {
    content.append(h("div", { class: "modal__banner" }, buildBanner({ kind: "error", text: state.verifyError })));
  }
  return { header, body, footer: buildFooter(ctl), closeButton };
}

export function focusStep2(ctl) {
  const state = ctl.state;
  const dialog = ctl.layer.dialog;
  if (state.planPrompt) {
    const checked = dialog.querySelector('input[name="login-plan"]:checked') ?? dialog.querySelector('input[name="login-plan"]');
    if (checked && !checked.disabled) {
      checked.focus();
      return;
    }
  }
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
  state.planPrompt = null;
  state.selectedPlanIndex = null;
  state.planError = null;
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
  state.codeError = t("add.codeRejected");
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
    state.codeError = t("add.codeRequired");
    state.codeRejected = false;
    ctl.render();
    return;
  }
  state.verifying = true;
  state.codeError = null;
  state.codeRejected = false;
  state.planPrompt = null;
  state.selectedPlanIndex = null;
  state.planError = null;
  state.verifyError = null;
  stopTimer(ctl);
  ctl.render();
  const result = await api.submitLoginCode(state.session.sessionId, code);
  state.verifying = false;
  if (result.ok && result.data.ok && result.data.status === "plan_selection_required" && result.data.planPrompt) {
    const prompt = result.data.planPrompt;
    const first = Array.isArray(prompt.options) && prompt.options.length > 0 ? prompt.options[0].index : null;
    state.planPrompt = prompt;
    state.selectedPlanIndex = first;
    state.planError = null;
    state.verifyError = null;
    if (typeof result.data.expiresAt === "string") {
      state.session.expiresAt = result.data.expiresAt;
    }
    startTimer(ctl);
    ctl.render();
    return;
  }
  if (result.ok && result.data.ok && result.data.account) {
    ctl.finishLogin(result.data);
    return;
  }
  if (result.status === 0) {
    state.verifyError = t("add.transportError");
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
  if (codeName === "duplicate_account") {
    state.step = 3;
    state.result = { kind: "error", errorType: "duplicate", alias, proxyUrl: state.session.proxyUrl };
    ctl.render();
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

export async function submitPlan(ctl) {
  const state = ctl.state;
  if (state.verifying || state.expired || state.urlLoading || !state.session || !state.planPrompt) {
    return;
  }
  const planIndex = state.selectedPlanIndex;
  if (!Number.isInteger(planIndex) || planIndex < 1) {
    state.planError = t("add.planRequired");
    ctl.render();
    return;
  }
  state.verifying = true;
  state.planError = null;
  state.verifyError = null;
  stopTimer(ctl);
  ctl.render();
  const result = await api.submitLoginPlan(state.session.sessionId, planIndex);
  state.verifying = false;
  if (result.ok && result.data.ok && result.data.account) {
    ctl.finishLogin(result.data);
    return;
  }
  if (result.status === 0) {
    state.verifyError = t("add.transportError");
    startTimer(ctl);
    ctl.render();
    return;
  }
  const codeName = result.data.code;
  const alias = state.session.alias;
  if (codeName === "invalid_plan") {
    state.planError = t("add.planInvalid");
    startTimer(ctl);
    ctl.render();
    return;
  }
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
  if (codeName === "duplicate_account") {
    state.step = 3;
    state.result = { kind: "error", errorType: "duplicate", alias, proxyUrl: state.session.proxyUrl };
    ctl.render();
    return;
  }
  if (codeName === "login_failed" || codeName === "not_signed_in") {
    const outcome = classifyLoginFailure(codeName, result.data.error);
    state.step = 3;
    state.result = { kind: "error", errorType: outcome === "inline" ? "unknown" : outcome, alias, proxyUrl: state.session.proxyUrl };
    ctl.render();
    return;
  }
  state.step = 3;
  state.result = { kind: "error", errorType: "unknown", alias, proxyUrl: state.session.proxyUrl };
  ctl.render();
}
