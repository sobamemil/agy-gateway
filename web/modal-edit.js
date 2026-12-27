import { h, iconButton, clear, buildBanner, makeButton, setBusy } from "./dom.js";
import { createModalLayer } from "./modal.js";
import { proxyHostPort, validateAliasInput, validateProxyInput } from "./format.js";
import * as api from "./api.js";
import { store, actions } from "./state.js";

const PROXY_ERROR = "올바른 프록시 주소를 입력하세요. 예: http://host:port";
const ALIAS_TAKEN = "이미 사용 중인 표시 이름입니다. 다른 이름을 입력하세요.";

function fieldBlock({ id, label, control, helper, errorText }) {
  const errorNode = h("div", { class: "field__error", id: `${id}-error`, text: errorText, hidden: !errorText });
  control.setAttribute("aria-describedby", `${id}-error`);
  return {
    wrap: h("div", { class: "field" }, h("div", { class: "field__label-row" }, h("label", { class: "field__label", for: id, text: label })), control, h("div", { class: "field__helper", text: helper }), errorNode),
    errorNode,
  };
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

function buildEditDialog(vm) {
  const aliasInput = h("input", { class: "input", id: "edit-alias", type: "text", value: vm.alias, maxlength: "40", autocomplete: "off", spellcheck: "false" });
  const proxyInput = h("input", { class: "input", id: "edit-proxy", type: "text", placeholder: vm.proxyLabel ? "변경하려면 새 주소 입력" : "설정 안 됨", autocomplete: "off", spellcheck: "false" });
  const aliasField = fieldBlock({ id: "edit-alias", label: "표시 이름", control: aliasInput, helper: "목록과 호출 로그에 표시됩니다.", errorText: "" });
  const proxyHelper = vm.proxyLabel
    ? "변경하려면 새 주소를 입력하세요. 비워 두면 현재 프록시를 유지합니다. http, https, socks5, socks5h를 지원합니다."
    : "비워 두면 직접 연결로 사용합니다. http, https, socks5, socks5h를 지원합니다.";
  const proxyField = fieldBlock({
    id: "edit-proxy",
    label: "HTTPS 프록시 (선택)",
    control: proxyInput,
    helper: proxyHelper,
    errorText: "",
  });
  const proxyClear = vm.proxyLabel
    ? h("input", { type: "checkbox", id: "edit-proxy-clear", class: "check-row__input" })
    : null;
  const proxyClearRow = proxyClear
    ? h(
        "label",
        { class: "check-row", for: "edit-proxy-clear" },
        proxyClear,
        h("span", { class: "check-row__mark", "aria-hidden": "true" }),
        h("span", { class: "check-row__text", text: "프록시 해제(직접 연결로 전환)" }),
      )
    : null;
  const bannerSlot = h("div", { class: "modal__banner", hidden: true });
  const body = h("div", { class: "modal__body" }, aliasField.wrap, proxyField.wrap, proxyClearRow);
  if (vm.proxyLabel) {
    const masked = proxyHostPort(vm.account.proxyUrl) ?? "설정됨";
    const current = h("div", { class: "field__helper", style: { marginTop: "0", marginBottom: "8px" }, text: `현재 프록시 · ${masked}` });
    body.insertBefore(current, proxyField.wrap);
  }
  const closeButton = iconButton({ name: "x", label: "닫기", onClick: () => apiRefs.cancel() });
  const cancelButton = makeButton({ variant: "ghost", label: "취소", onClick: () => apiRefs.cancel() });
  const saveButton = makeButton({ variant: "primary", label: "저장" });
  saveButton.type = "submit";
  const header = h("div", { class: "modal__header" }, h("div", { class: "modal__top" }, h("span", { class: "modal__eyebrow", text: "계정 설정" }), closeButton), h("h2", { class: "modal__title", id: "edit-account-title", text: vm.alias }));
  const footer = h("div", { class: "modal__footer" }, cancelButton, saveButton);
  body.append(bannerSlot);
  const apiRefs = { cancel() {} };
  return { aliasInput, proxyInput, proxyClear, aliasField, proxyField, bannerSlot, body, header, footer, closeButton, cancelButton, saveButton, apiRefs };
}

async function submitEdit(layer, vm, refs, status, ui) {
  if (status.saving) {
    return;
  }
  const aliasResult = validateAliasInput(refs.aliasInput.value);
  const proxyCleared = Boolean(refs.proxyClear && refs.proxyClear.checked);
  const proxyRaw = refs.proxyInput.value.trim();
  const currentProxy = typeof vm.account.proxyUrl === "string" ? vm.account.proxyUrl : "";
  const proxyUnchanged = proxyRaw.length === 0 || proxyRaw === currentProxy || proxyRaw.includes("[REDACTED]");
  const proxyResult = proxyCleared ? { ok: true, value: null } : validateProxyInput(proxyUnchanged ? "" : proxyRaw);
  setFieldError(refs.aliasInput, refs.aliasField.errorNode, aliasResult.ok ? "" : aliasResult.message);
  setFieldError(refs.proxyInput, refs.proxyField.errorNode, proxyResult.ok || proxyCleared ? "" : PROXY_ERROR);
  if (!aliasResult.ok) {
    refs.aliasInput.focus();
    return;
  }
  if (!proxyResult.ok) {
    refs.proxyInput.focus();
    return;
  }
  const patch = { alias: aliasResult.value };
  if (proxyCleared) {
    patch.proxyUrl = null;
  } else if (!proxyUnchanged && proxyResult.value !== null) {
    patch.proxyUrl = proxyResult.value;
  }
  status.serverError = false;
  ui.refreshBanner();
  ui.setSaving(true);
  const result = await api.patchAccount(vm.account.id, patch);
  if (result.ok) {
    layer.destroy();
    actions.applyAccountUpdate(result.data.account);
    return;
  }
  ui.setSaving(false);
  if (result.data.code === "alias_taken" || result.data.code === "invalid_alias") {
    setFieldError(refs.aliasInput, refs.aliasField.errorNode, ALIAS_TAKEN);
    refs.aliasInput.focus();
  } else if (result.data.code === "invalid_proxy") {
    setFieldError(refs.proxyInput, refs.proxyField.errorNode, PROXY_ERROR);
    refs.proxyInput.focus();
  } else {
    status.serverError = true;
    ui.refreshBanner();
  }
}

/** Edit account dialog: alias + optional new proxy. Never prefills proxy credentials. */
export function openEditDialog(vm) {
  const status = { saving: false, serverError: false };
  const refs = buildEditDialog(vm);
  const layer = createModalLayer({ labelledBy: "edit-account-title", widthClass: "modal--edit", tag: "form", onSubmit: () => void submitEdit(layer, vm, refs, status, ui) });

  const ui = {
    refreshBanner() {
      refs.bannerSlot.hidden = !status.serverError;
      clear(refs.bannerSlot, status.serverError ? buildBanner({ kind: "error", text: "계정 설정을 저장하지 못했습니다. 다시 시도해 주세요." }) : []);
    },
    cancel() {
      if (!status.saving) {
        layer.destroy();
      }
    },
    setSaving(next) {
      status.saving = next;
      refs.aliasInput.disabled = next;
      refs.proxyInput.disabled = next || Boolean(refs.proxyClear && refs.proxyClear.checked);
      if (refs.proxyClear) {
        refs.proxyClear.disabled = next;
      }
      refs.cancelButton.disabled = next;
      refs.closeButton.disabled = next;
      setBusy(refs.saveButton, next, "저장 중…", null, "저장");
      if (!next) {
        refs.saveButton.disabled = false;
      }
    },
  };

  refs.apiRefs.cancel = ui.cancel;
  refs.aliasInput.addEventListener("input", () => setFieldError(refs.aliasInput, refs.aliasField.errorNode, ""));
  refs.proxyInput.addEventListener("input", () => setFieldError(refs.proxyInput, refs.proxyField.errorNode, ""));
  if (refs.proxyClear) {
    refs.proxyClear.addEventListener("change", () => {
      setFieldError(refs.proxyInput, refs.proxyField.errorNode, "");
      refs.proxyInput.disabled = refs.proxyClear.checked || status.saving;
    });
  }
  layer.setEscape(ui.cancel);
  clear(layer.dialog, refs.header, refs.body, refs.footer);
  refs.aliasInput.focus();
  refs.aliasInput.select();
}

/** Delete confirmation dialog (never uses confirm()). */
export function openDeleteDialog(vm) {
  const layer = createModalLayer({ labelledBy: "delete-account-title", widthClass: "modal--sm" });
  let deleting = false;
  const bannerSlot = h("div", { class: "modal__banner", hidden: true });
  const closeButton = iconButton({ name: "x", label: "닫기", onClick: () => cancel() });
  const cancelButton = makeButton({ variant: "ghost", label: "취소", onClick: () => cancel() });
  const deleteButton = makeButton({ variant: "danger", label: "계정 삭제", onClick: () => void confirmDelete() });
  const header = h("div", { class: "modal__header" }, h("div", { class: "modal__top" }, h("span", { class: "modal__eyebrow", text: "계정 삭제" }), closeButton), h("h2", { class: "modal__title", id: "delete-account-title", text: `${vm.alias} 계정을 삭제할까요?` }));
  const body = h("div", { class: "modal__body" }, h("p", { class: "modal__intro", style: { marginBottom: "0" }, text: "이 계정의 로그인 정보와 쿠키가 이 Mac에서 제거됩니다. 호출 기록은 유지됩니다." }), bannerSlot);
  const footer = h("div", { class: "modal__footer" }, cancelButton, deleteButton);

  function cancel() {
    if (!deleting) {
      layer.destroy();
    }
  }

  function showError(show) {
    bannerSlot.hidden = !show;
    clear(bannerSlot, show ? buildBanner({ kind: "error", text: "계정을 삭제하지 못했습니다. 다시 시도해 주세요." }) : []);
  }

  async function confirmDelete() {
    if (deleting) {
      return;
    }
    deleting = true;
    showError(false);
    cancelButton.disabled = true;
    closeButton.disabled = true;
    setBusy(deleteButton, true, "삭제 중…", null, "계정 삭제");
    const result = await api.deleteAccount(vm.account.id);
    if (result.ok) {
      layer.destroy();
      store.staleIds.delete(vm.account.id);
      actions.reloadAccounts();
      return;
    }
    deleting = false;
    cancelButton.disabled = false;
    closeButton.disabled = false;
    setBusy(deleteButton, false, "삭제 중…", null, "계정 삭제");
    showError(true);
  }

  layer.setEscape(cancel);
  clear(layer.dialog, header, body, footer);
  cancelButton.focus();
}
