import * as api from "./api.js";
import { store, actions, DEFAULT_SETTINGS } from "./state.js";
import { draftFromSettings, settingsPatchFromDraft, validateSettingsDraft } from "./render-settings.js";

export async function reloadSettings() {
  if (store.saving) {
    return;
  }
  store.settingsError = false;
  store.settingsLoaded = false;
  actions.renderSettings();
  actions.renderHeader();
  const res = await api.getSettings();
  if (res.ok && res.data.settings) {
    store.settings = res.data.settings;
    store.settingsLoaded = true;
    store.settingsError = false;
    store.draft = draftFromSettings(store.settings);
    store.savedAt = null;
    store.saveError = false;
    store.settingsFieldErrors = {};
  } else {
    store.settingsError = true;
    if (res.status === 0) {
      actions.markOffline();
    }
  }
  actions.renderSettings();
  actions.renderHeader();
  actions.updateTabDot();
}

export function resetSettingsDraft() {
  if (store.saving) {
    return;
  }
  store.draft = draftFromSettings(DEFAULT_SETTINGS);
  store.settingsFieldErrors = {};
  store.saveError = false;
  store.savedAt = null;
  actions.renderSettings();
}

export async function saveSettings() {
  if (store.saving || !store.draft || !store.settingsDirty) {
    return;
  }
  const validation = validateSettingsDraft(store.draft);
  if (!validation.valid) {
    store.settingsFieldErrors = validation.errors;
    actions.renderSettings();
    const firstKey = Object.keys(validation.errors)[0];
    const input = document.getElementById(`setting-${firstKey}`);
    if (input) {
      input.focus();
    }
    return;
  }
  store.saving = true;
  store.saveError = false;
  store.settingsFieldErrors = {};
  actions.renderSettings();
  const res = await api.patchSettings(settingsPatchFromDraft(store.draft));
  store.saving = false;
  if (res.ok && res.data.ok && res.data.settings) {
    store.settings = res.data.settings;
    store.draft = draftFromSettings(res.data.settings);
    store.savedAt = new Date();
    store.saveError = false;
    store.settingsDirty = false;
    actions.renderHeader();
    actions.renderSettings();
    actions.renderAccounts();
    return;
  }
  store.saveError = true;
  actions.renderSettings();
}
