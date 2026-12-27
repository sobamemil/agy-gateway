import { h, iconButton, clear, buildBanner, makeButton, setBusy } from "./dom.js";
import { createModalLayer } from "./modal.js";
import { proxyHostPort, validateAliasInput, validateProxyInput } from "./format.js";
import * as api from "./api.js";
import { store, actions } from "./state.js";
import { t } from "./i18n.js";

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
  const proxyInput = h("input", { class: "input", id: "edit-proxy", type: "text", placeholder: vm.proxyLabel ? t("edit.proxyPlaceholderSet") : t("edit.proxyPlaceholderUnset"), autocomplete: "off", spellcheck: "false" });
  const aliasField = fieldBlock({ id: "edit-alias", label: t("edit.aliasLabel"), control: aliasInput, helper: t("edit.aliasHelper"), errorText: "" });
  const proxyHelper = vm.proxyLabel ? t("edit.proxyHelperSet") : t("edit.proxyHelperUnset");
  const proxyField = fieldBlock({
    id: "edit-proxy",
    label: t("edit.proxyLabel"),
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
        h("span", { class: "check-row__text", text: t("edit.proxyClear") }),
      )
    : null;
  const bannerSlot = h("div", { class: "modal__banner", hidden: true });
  const body = h("div", { class: "modal__body" }, aliasField.wrap, proxyField.wrap, proxyClearRow);
  if (vm.proxyLabel) {
    const masked = proxyHostPort(vm.account.proxyUrl) ?? t("edit.proxyConfigured");
    const current = h("div", { class: "field__helper", style: { marginTop: "0", marginBottom: "8px" }, text: t("edit.proxyCurrent", { masked }) });
    body.insertBefore(current, proxyField.wrap);
  }
  const closeButton = iconButton({ name: "x", label: t("common.close"), onClick: () => apiRefs.cancel() });
  const cancelButton = makeButton({ variant: "ghost", label: t("common.cancel"), onClick: () => apiRefs.cancel() });
  const saveButton = makeButton({ variant: "primary", label: t("common.save") });
  saveButton.type = "submit";
  const header = h("div", { class: "modal__header" }, h("div", { class: "modal__top" }, h("span", { class: "modal__eyebrow", text: t("edit.titleEyebrow") }), closeButton), h("h2", { class: "modal__title", id: "edit-account-title", text: vm.alias }));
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
  setFieldError(refs.proxyInput, refs.proxyField.errorNode, proxyResult.ok || proxyCleared ? "" : t("proxy.error"));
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
    setFieldError(refs.aliasInput, refs.aliasField.errorNode, t("alias.taken"));
    refs.aliasInput.focus();
  } else if (result.data.code === "invalid_proxy") {
    setFieldError(refs.proxyInput, refs.proxyField.errorNode, t("proxy.error"));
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
      clear(refs.bannerSlot, status.serverError ? buildBanner({ kind: "error", text: t("edit.saveError") }) : []);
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
      setBusy(refs.saveButton, next, t("common.saving"), null, t("common.save"));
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
  const closeButton = iconButton({ name: "x", label: t("common.close"), onClick: () => cancel() });
  const cancelButton = makeButton({ variant: "ghost", label: t("common.cancel"), onClick: () => cancel() });
  const deleteButton = makeButton({ variant: "danger", label: t("delete.confirm"), onClick: () => void confirmDelete() });
  const header = h("div", { class: "modal__header" }, h("div", { class: "modal__top" }, h("span", { class: "modal__eyebrow", text: t("delete.eyebrow") }), closeButton), h("h2", { class: "modal__title", id: "delete-account-title", text: t("delete.title", { alias: vm.alias }) }));
  const body = h("div", { class: "modal__body" }, h("p", { class: "modal__intro", style: { marginBottom: "0" }, text: t("delete.body") }), bannerSlot);
  const footer = h("div", { class: "modal__footer" }, cancelButton, deleteButton);

  function cancel() {
    if (!deleting) {
      layer.destroy();
    }
  }

  function showError(show) {
    bannerSlot.hidden = !show;
    clear(bannerSlot, show ? buildBanner({ kind: "error", text: t("delete.error") }) : []);
  }

  async function confirmDelete() {
    if (deleting) {
      return;
    }
    deleting = true;
    showError(false);
    cancelButton.disabled = true;
    closeButton.disabled = true;
    setBusy(deleteButton, true, t("common.deleting"), null, t("delete.confirm"));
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
    setBusy(deleteButton, false, t("common.deleting"), null, t("delete.confirm"));
    showError(true);
  }

  layer.setEscape(cancel);
  clear(layer.dialog, header, body, footer);
  cancelButton.focus();
}
