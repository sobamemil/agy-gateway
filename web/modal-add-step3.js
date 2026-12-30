import { h, buildBanner, makeButton, setBusy } from "./dom.js";
import { icon } from "./icons.js";
import { buildModalHeader, progressSegments } from "./modal.js";
import { buildQuotaPreview } from "./quota.js";
import * as api from "./api.js";
import { t } from "./i18n.js";

const ERROR_KEYS = {
  expired: { titleKey: "add.errExpiredTitle", msgKey: "add.errExpiredMsg", hintKey: "add.errExpiredHint", tone: "warn" },
  denied: { titleKey: "add.errDeniedTitle", msgKey: "add.errDeniedMsg", hintKey: "add.errDeniedHint", tone: "warn" },
  duplicate: { titleKey: "add.errDuplicateTitle", msgKey: "add.errDuplicateMsg", hintKey: "add.errDuplicateHint", tone: "warn" },
  blocked: { titleKey: "add.errBlockedTitle", msgKey: "add.errBlockedMsg", hintKey: "add.errBlockedHint", tone: "danger" },
  unknown: { titleKey: "add.errUnknownTitle", msgKey: "add.errUnknownMsg", hintKey: "add.errUnknownHint", tone: "danger" },
};

function errorCopy(ctl) {
  const state = ctl.state;
  const spec = ERROR_KEYS[state.result.errorType] ?? ERROR_KEYS.unknown;
  const base = { title: t(spec.titleKey), message: t(spec.msgKey), hint: t(spec.hintKey), tone: spec.tone };
  if (!state.newSessionError) {
    return base;
  }
  return { ...base, message: t("add.newSessionFail"), hint: t("add.newSessionFailHint") };
}

function buildStep3Success(ctl, result) {
  const state = ctl.state;
  const { header, closeButton } = buildModalHeader({
    eyebrow: t("add.step3EyebrowDone"),
    titleId: "add-account-title",
    title: t("add.step3SuccessTitle"),
    onClose: () => ctl.cancel(),
    segments: progressSegments(2, 2),
  });
  closeButton.disabled = state.busy;
  const quota = result.account?.quota ?? null;
  const content = h("div", { class: "step-fade" }, h("p", { class: "modal__intro", text: t("add.step3SuccessIntro", { alias: result.alias }) }));
  if (!quota) {
    content.append(buildBanner({ kind: "warning", text: t("add.step3QuotaWarn") }));
    content.append(h("div", { style: { height: "12px" } }));
  }
  content.append(buildQuotaPreview({ quota, captionNote: result.captionNote ?? null }));
  const another = makeButton({ variant: "ghost", label: t("add.addAnother"), onClick: () => ctl.resetToStep1(), className: "btn--lg" });
  another.disabled = state.busy;
  const done = makeButton({ variant: "primary", label: t("common.done") });
  done.type = "submit";
  return { header, body: h("div", { class: "modal__body" }, content), footer: h("div", { class: "modal__footer" }, another, done), closeButton };
}

function buildStep3Partial(ctl, result) {
  const state = ctl.state;
  const { header, closeButton } = buildModalHeader({
    eyebrow: t("add.step3EyebrowDone"),
    titleId: "add-account-title",
    title: t("add.step3PartialTitle"),
    onClose: () => ctl.cancel(),
    segments: progressSegments(2, 2),
  });
  closeButton.disabled = state.busy;
  const content = h(
    "div",
    { class: "step-fade" },
    h("p", { class: "modal__intro", text: t("add.step3PartialIntro", { alias: result.alias }) }),
  );
  const preview = buildQuotaPreview({ quota: null, stale: false });
  if (state.quotaRetrying) {
    preview.classList.add("is-loading");
  }
  content.append(preview);
  if (state.quotaRetryError) {
    content.append(h("div", { class: "modal__banner" }, buildBanner({ kind: "error", text: t("add.step3QuotaRetryErr") })));
  }
  const later = makeButton({ variant: "ghost", label: t("common.later"), onClick: () => ctl.closeAndRefresh(), className: "btn--lg" });
  later.disabled = state.busy;
  const retry = makeButton({ variant: "primary", label: t("common.retry") });
  retry.type = "submit";
  if (state.quotaRetrying) {
    setBusy(retry, true, t("common.loading"), null, t("common.retry"));
  }
  return { header, body: h("div", { class: "modal__body" }, content), footer: h("div", { class: "modal__footer" }, later, retry), closeButton };
}

function buildStep3Error(ctl) {
  const state = ctl.state;
  const copy = errorCopy(ctl);
  const { header, closeButton } = buildModalHeader({
    eyebrow: t("add.step3EyebrowCheck"),
    titleId: "add-account-title",
    title: copy.title,
    onClose: () => ctl.cancel(),
    segments: progressSegments(2, 2, true),
  });
  closeButton.disabled = state.busy;
  const iconWrap = h("div", { class: `step3-icon${copy.tone === "warn" ? " step3-icon--warn" : ""}` }, icon("alert", 16));
  const content = h(
    "div",
    { class: "step-fade" },
    iconWrap,
    h("p", { class: "step3-msg", text: copy.message }),
    h("p", { class: "step3-hint", text: copy.hint }),
  );
  if (state.newSessionError && state.newSessionBanner) {
    content.append(h("div", { class: "modal__banner" }, buildBanner({ kind: "error", text: state.newSessionBanner })));
  }
  const cancel = makeButton({ variant: "ghost", label: t("common.cancel"), onClick: () => ctl.cancel(), className: "btn--lg" });
  cancel.disabled = state.busy;
  const retry = makeButton({ variant: "primary", label: t("common.retry") });
  retry.type = "submit";
  if (state.busy) {
    setBusy(retry, true, t("common.preparing"), null, t("common.retry"));
  }
  return { header, body: h("div", { class: "modal__body" }, content), footer: h("div", { class: "modal__footer" }, cancel, retry), closeButton };
}

export function buildStep3(ctl) {
  const result = ctl.state.result;
  if (result && result.kind === "success") {
    return buildStep3Success(ctl, result);
  }
  if (result && result.kind === "partial") {
    return buildStep3Partial(ctl, result);
  }
  return buildStep3Error(ctl);
}

export async function retryNewSession(ctl) {
  const state = ctl.state;
  if (state.busy || !state.result) {
    return;
  }
  const { alias, proxyUrl = "" } = state.result;
  state.busy = true;
  state.busyLabel = t("common.preparing");
  state.newSessionError = false;
  state.newSessionBanner = null;
  ctl.render();
  const result = await api.startLogin(alias, proxyUrl || undefined);
  state.busy = false;
  if (result.ok && result.data.ok && typeof result.data.sessionId === "string") {
    state.step = 2;
    state.result = null;
    state.session = {
      sessionId: result.data.sessionId,
      alias: typeof result.data.alias === "string" ? result.data.alias : alias,
      proxyUrl,
      loginUrl: typeof result.data.loginUrl === "string" ? result.data.loginUrl : "",
      expiresAt: typeof result.data.expiresAt === "string" ? result.data.expiresAt : null,
      startedAt: Date.now(),
    };
    state.elapsed = 0;
    state.code = "";
    state.codeError = null;
    state.codeRejected = false;
    state.planPrompt = null;
    state.selectedPlanIndex = null;
    state.planError = null;
    state.verifyError = null;
    state.expired = false;
    state.urlError = false;
    state.urlLoading = false;
    ctl.render();
    ctl.startTimer();
    return;
  }
  state.newSessionError = true;
  state.newSessionBanner = result.status === 0 ? t("add.transportError") : t("add.newSessionFail");
  ctl.render();
}

export async function retryQuota(ctl) {
  const state = ctl.state;
  if (state.busy || !state.result || state.result.kind !== "partial") {
    return;
  }
  const partial = state.result;
  state.busy = true;
  state.busyLabel = t("common.loading");
  state.quotaRetrying = true;
  state.quotaRetryError = null;
  ctl.render();
  const result = await api.refreshAccount(partial.account.id);
  state.quotaRetrying = false;
  state.busy = false;
  if (result.ok && result.data.ok && result.data.account) {
    state.result = { kind: "success", alias: partial.alias, account: result.data.account, captionNote: t("quota.fetchedOk"), proxyUrl: partial.proxyUrl ?? "" };
    ctl.render();
    return;
  }
  state.quotaRetryError = true;
  ctl.render();
}
