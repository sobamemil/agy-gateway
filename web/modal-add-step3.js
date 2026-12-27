import { h, buildBanner, makeButton, setBusy } from "./dom.js";
import { icon } from "./icons.js";
import { buildModalHeader, progressSegments } from "./modal.js";
import { buildQuotaPreview } from "./quota.js";
import * as api from "./api.js";

const ERROR_COPY = {
  expired: { title: "로그인 시간이 만료되었습니다", message: "Google 로그인을 제한 시간 안에 마치지 못했습니다.", hint: "새 로그인 주소를 받아 다시 시도하세요.", tone: "warn" },
  denied: { title: "Google 로그인을 완료하지 못했습니다", message: "브라우저에서 로그인이 거부되었거나 취소되었습니다.", hint: "다시 시도하면 새 로그인 주소가 만들어집니다.", tone: "warn" },
  blocked: { title: "차단이 감지되었습니다", message: "Google이 이 로그인 시도를 차단했습니다.", hint: "잠시 후 다른 네트워크나 프록시로 다시 시도하세요.", tone: "danger" },
  unknown: { title: "계정을 추가하지 못했습니다", message: "계정 정보를 마무리하는 중 문제가 발생했습니다.", hint: "잠시 후 다시 시도하세요. 문제가 계속되면 새 시크릿 창에서 로그인하세요.", tone: "danger" },
};

function errorCopy(ctl) {
  const state = ctl.state;
  const base = ERROR_COPY[state.result.errorType] ?? ERROR_COPY.unknown;
  if (!state.newSessionError) {
    return base;
  }
  return { ...base, message: "로그인 주소를 다시 만들지 못했습니다.", hint: "게이트웨이 연결을 확인한 뒤 다시 시도하세요." };
}

function buildStep3Success(ctl, result) {
  const state = ctl.state;
  const { header, closeButton } = buildModalHeader({
    eyebrow: "3 / 3 · 완료",
    titleId: "add-account-title",
    title: "계정이 추가되었습니다",
    onClose: () => ctl.cancel(),
    segments: progressSegments(2, 2),
  });
  closeButton.disabled = state.busy;
  const quota = result.account?.quota ?? null;
  const content = h("div", { class: "step-fade" }, h("p", { class: "modal__intro", text: `${result.alias} 계정의 쿼터를 확인했습니다. 이제 우선순위에 따라 호출이 분배됩니다.` }));
  if (!quota) {
    content.append(buildBanner({ kind: "warning", text: "쿼터 정보는 계정 풀에서 다시 새로고침할 수 있습니다." }));
    content.append(h("div", { style: { height: "12px" } }));
  }
  content.append(buildQuotaPreview({ quota, captionNote: result.captionNote ?? null }));
  const another = makeButton({ variant: "ghost", label: "또 다른 계정 추가", onClick: () => ctl.resetToStep1(), className: "btn--lg" });
  another.disabled = state.busy;
  const done = makeButton({ variant: "primary", label: "완료" });
  done.type = "submit";
  return { header, body: h("div", { class: "modal__body" }, content), footer: h("div", { class: "modal__footer" }, another, done), closeButton };
}

function buildStep3Partial(ctl, result) {
  const state = ctl.state;
  const { header, closeButton } = buildModalHeader({
    eyebrow: "3 / 3 · 완료",
    titleId: "add-account-title",
    title: "계정은 추가되었지만 쿼터를 불러오지 못했습니다",
    onClose: () => ctl.cancel(),
    segments: progressSegments(2, 2),
  });
  closeButton.disabled = state.busy;
  const content = h(
    "div",
    { class: "step-fade" },
    h("p", { class: "modal__intro", text: `${result.alias} 계정은 정상적으로 추가되었습니다. 쿼터는 나중에 계정 풀에서 다시 새로고침할 수 있습니다.` }),
  );
  const preview = buildQuotaPreview({ quota: null, stale: false });
  if (state.quotaRetrying) {
    preview.classList.add("is-loading");
  }
  content.append(preview);
  if (state.quotaRetryError) {
    content.append(h("div", { class: "modal__banner" }, buildBanner({ kind: "error", text: "쿼터를 다시 불러오지 못했습니다. 잠시 후 다시 시도하세요." })));
  }
  const later = makeButton({ variant: "ghost", label: "나중에 하기", onClick: () => ctl.closeAndRefresh(), className: "btn--lg" });
  later.disabled = state.busy;
  const retry = makeButton({ variant: "primary", label: "다시 시도" });
  retry.type = "submit";
  if (state.quotaRetrying) {
    setBusy(retry, true, "불러오는 중…", null, "다시 시도");
  }
  return { header, body: h("div", { class: "modal__body" }, content), footer: h("div", { class: "modal__footer" }, later, retry), closeButton };
}

function buildStep3Error(ctl) {
  const state = ctl.state;
  const copy = errorCopy(ctl);
  const { header, closeButton } = buildModalHeader({
    eyebrow: "3 / 3 · 확인 필요",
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
  const cancel = makeButton({ variant: "ghost", label: "취소", onClick: () => ctl.cancel(), className: "btn--lg" });
  cancel.disabled = state.busy;
  const retry = makeButton({ variant: "primary", label: "다시 시도" });
  retry.type = "submit";
  if (state.busy) {
    setBusy(retry, true, "준비 중…", null, "다시 시도");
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
  state.busyLabel = "준비 중…";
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
    state.verifyError = null;
    state.expired = false;
    state.urlError = false;
    state.urlLoading = false;
    ctl.render();
    ctl.startTimer();
    return;
  }
  state.newSessionError = true;
  state.newSessionBanner = result.status === 0 ? "게이트웨이에 연결할 수 없습니다. 잠시 후 다시 시도하세요." : "로그인 주소를 다시 만들지 못했습니다.";
  ctl.render();
}

export async function retryQuota(ctl) {
  const state = ctl.state;
  if (state.busy || !state.result || state.result.kind !== "partial") {
    return;
  }
  const partial = state.result;
  state.busy = true;
  state.busyLabel = "불러오는 중…";
  state.quotaRetrying = true;
  state.quotaRetryError = null;
  ctl.render();
  const result = await api.refreshAccount(partial.account.id);
  state.quotaRetrying = false;
  state.busy = false;
  if (result.ok && result.data.ok && result.data.account) {
    state.result = { kind: "success", alias: partial.alias, account: result.data.account, captionNote: "쿼터를 불러왔습니다", proxyUrl: partial.proxyUrl ?? "" };
    ctl.render();
    return;
  }
  state.quotaRetryError = true;
  ctl.render();
}
