import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

interface I18nModule {
  readonly STORAGE_KEY: string;
  readonly initLocale: () => string;
  readonly getLocale: () => string;
  readonly setLocale: (locale: string, opts?: { persist?: boolean }) => string;
  readonly onLocaleChange: (listener: (locale: string) => void) => () => void;
  readonly t: (key: string, params?: Record<string, string | number>) => string;
  readonly applyDocumentLang: (locale?: string) => void;
  readonly hasQueryLocaleOverride: () => boolean;
}

type Dict = Record<string, string>;

const webDirUrl = new URL("../../web/", import.meta.url);
const i18nUrl = new URL("../../web/i18n.js", import.meta.url).href;
const enUrl = new URL("../../web/i18n-en.js", import.meta.url).href;
const koUrl = new URL("../../web/i18n-ko.js", import.meta.url).href;

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{([a-zA-Z0-9_]+)\}/gu) ?? [];
  return [...new Set(matches)].sort();
}

function withMockBrowser<T>(
  opts: {
    search?: string;
    stored?: string | null;
    storageThrows?: boolean;
    navLang?: string;
    navLanguages?: readonly string[];
    noNavigator?: boolean;
  },
  fn: (ctx: {
    setSearch: (next: string) => void;
    storageWrites: Array<[string, string]>;
    storageRemoves: string[];
    docEl: { lang: string };
    fireStorage: (key: string | null, newValue: string | null) => void;
    setStored: (val: string | null) => void;
  }) => Promise<T>,
): Promise<T> {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

  const storageWrites: Array<[string, string]> = [];
  const storageRemoves: string[] = [];
  let currentStored: string | null = opts.stored ?? null;
  let currentSearch = opts.search ?? "";
  const docEl = { lang: "en" };
  const windowListeners = new Map<string, Array<(ev: unknown) => void>>();

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) {
        if (opts.storageThrows) throw new Error("blocked");
        return key === "agy-gateway-lang" ? currentStored : null;
      },
      setItem(key: string, val: string) {
        if (opts.storageThrows) throw new Error("blocked");
        storageWrites.push([key, val]);
        if (key === "agy-gateway-lang") currentStored = val;
      },
      removeItem(key: string) {
        if (opts.storageThrows) throw new Error("blocked");
        storageRemoves.push(key);
        if (key === "agy-gateway-lang") currentStored = null;
      },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { documentElement: docEl },
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      get search() {
        return currentSearch;
      },
    },
  });
  if (opts.noNavigator) {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: undefined });
  } else {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        language: opts.navLang ?? "en-US",
        languages: opts.navLanguages ?? [opts.navLang ?? "en-US"],
      },
    });
  }
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener(type: string, cb: (ev: unknown) => void) {
        const list = windowListeners.get(type) ?? [];
        list.push(cb);
        windowListeners.set(type, list);
      },
    },
  });

  const restore = () => {
    const entries: Array<[string, PropertyDescriptor | undefined]> = [
      ["localStorage", prevStorage],
      ["document", prevDocument],
      ["location", prevLocation],
      ["navigator", prevNavigator],
      ["window", prevWindow],
    ];
    for (const [key, desc] of entries) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };

  return fn({
    setSearch(next) {
      currentSearch = next;
    },
    storageWrites,
    storageRemoves,
    docEl,
    setStored(val) {
      currentStored = val;
    },
    fireStorage(key, newValue) {
      const list = windowListeners.get("storage") ?? [];
      for (const cb of list) cb({ key, newValue });
    },
  }).finally(restore);
}

let importCounter = 0;
async function loadFreshI18n(): Promise<I18nModule> {
  importCounter += 1;
  return (await import(`${i18nUrl}?t=${Date.now()}-${importCounter}`)) as I18nModule;
}

test("i18n dictionaries have full key parity, placeholder parity, and zero Hangul in EN", async () => {
  const enMod = (await import(enUrl)) as { EN: Dict };
  const koMod = (await import(koUrl)) as { KO: Dict };
  const enKeys = Object.keys(enMod.EN).sort();
  const koKeys = Object.keys(koMod.KO).sort();

  assert.deepEqual(koKeys, enKeys, "EN and KO dictionaries must contain the exact same keys");
  for (const key of enKeys) {
    assert.equal(typeof enMod.EN[key], "string", `EN[${key}] must be a string`);
    assert.equal(typeof koMod.KO[key], "string", `KO[${key}] must be a string`);
    assert.equal(/[가-힣]/u.test(enMod.EN[key]), false, `EN[${key}] must not contain Hangul: ${enMod.EN[key]}`);
    assert.deepEqual(
      extractPlaceholders(koMod.KO[key]),
      extractPlaceholders(enMod.EN[key]),
      `Placeholder mismatch for key "${key}"`,
    );
  }
});

test("i18n initLocale resolution priority: ?lang= > localStorage > navigator.language > en", async () => {
  await withMockBrowser({ search: "?lang=KO", stored: "en", navLang: "en-US" }, async (ctx) => {
    const mod = await loadFreshI18n();
    assert.equal(mod.STORAGE_KEY, "agy-gateway-lang");
    assert.equal(mod.initLocale(), "ko");
    assert.equal(mod.getLocale(), "ko");
    assert.equal(mod.hasQueryLocaleOverride(), true);
    assert.equal(ctx.docEl.lang, "ko");
    assert.equal(ctx.storageWrites.length, 0, "?lang= override must not overwrite localStorage");
  });

  await withMockBrowser({ search: "", stored: "ko", navLang: "en-US" }, async (ctx) => {
    const mod = await loadFreshI18n();
    assert.equal(mod.initLocale(), "ko");
    assert.equal(mod.hasQueryLocaleOverride(), false);
    assert.equal(ctx.docEl.lang, "ko");
  });

  await withMockBrowser({ search: "", stored: null, navLang: "ko-KR" }, async (ctx) => {
    const mod = await loadFreshI18n();
    assert.equal(mod.initLocale(), "ko");
    assert.equal(ctx.docEl.lang, "ko");
  });

  await withMockBrowser({ search: "", stored: null, navLang: "fr-FR", navLanguages: ["fr-FR", "en-US"] }, async () => {
    const mod = await loadFreshI18n();
    assert.equal(mod.initLocale(), "en");
  });

  await withMockBrowser({ search: "", stored: null, noNavigator: true }, async () => {
    const mod = await loadFreshI18n();
    assert.equal(mod.initLocale(), "en");
  });
});

test("i18n handles blocked localStorage, cross-tab storage sync, and interpolation fallbacks", async () => {
  await withMockBrowser({ storageThrows: true, navLang: "en-US" }, async (ctx) => {
    const mod = await loadFreshI18n();
    const seen: string[] = [];
    const unsubscribe = mod.onLocaleChange((loc) => seen.push(loc));
    assert.equal(mod.initLocale(), "en");
    assert.equal(mod.setLocale("ko", { persist: true }), "ko");
    assert.equal(mod.getLocale(), "ko");
    assert.equal(ctx.docEl.lang, "ko");
    assert.deepEqual(seen, ["ko"]);
    assert.equal(mod.t("missing.key.xyz"), "missing.key.xyz");
    unsubscribe();
  });

  await withMockBrowser({ search: "", stored: "en", navLang: "en-US" }, async (ctx) => {
    const mod = await loadFreshI18n();
    mod.initLocale();
    const seen: string[] = [];
    mod.onLocaleChange((loc) => seen.push(loc));
    ctx.fireStorage("agy-gateway-lang", "ko");
    assert.equal(mod.getLocale(), "ko");
    assert.equal(ctx.docEl.lang, "ko");
    assert.deepEqual(seen, ["ko"]);
    ctx.setStored("en");
    ctx.fireStorage(null, null);
    assert.equal(mod.getLocale(), "en");
    assert.equal(ctx.docEl.lang, "en");
  });

  await withMockBrowser({ search: "?lang=en", stored: "en", navLang: "en-US" }, async (ctx) => {
    const mod = await loadFreshI18n();
    mod.initLocale();
    ctx.fireStorage("agy-gateway-lang", "ko");
    assert.equal(mod.getLocale(), "en", "cross-tab storage sync must not override active ?lang= query param");
    ctx.setSearch("");
    ctx.fireStorage("agy-gateway-lang", "ko");
    assert.equal(mod.getLocale(), "ko", "cross-tab sync resumes once ?lang= is removed");
  });
});

test("web/ contains zero hardcoded Hangul outside i18n-ko.js and the native Korean label", () => {
  const entries = readdirSync(webDirUrl).filter((name) => name.endsWith(".js") || name.endsWith(".html") || name.endsWith(".css"));
  const offenders: string[] = [];
  for (const name of entries) {
    if (name === "i18n-ko.js") continue;
    const text = readFileSync(new URL(name, webDirUrl), "utf8");
    const lines = text.split("\n");
    lines.forEach((line, idx) => {
      if (!/[가-힣]/u.test(line)) return;
      if (name === "render-preferences.js" && line.includes("한국어") && !/[가-힣]/u.test(line.replaceAll("한국어", ""))) {
        return;
      }
      offenders.push(`${name}:${idx + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `Found unexpected Hangul outside i18n-ko.js:\n${offenders.join("\n")}`);
});

test("Round 2 regression: locale-neutral validation errors, probe checks, and row banners switch cleanly ko -> en", async () => {
  const i18n = (await import(i18nUrl)) as I18nModule;
  const settingsMod = (await import(new URL("../../web/render-settings.js", import.meta.url).href)) as {
    NUMBER_FIELDS: ReadonlyArray<{ key: string; errorKey: string; min: number; max: number }>;
    validateSettingsFieldKey: (field: { key: string; errorKey: string; min: number; max: number }, rawValue: string) => string;
    validateSettingsDraft: (draft: Record<string, string>) => { valid: boolean; errors: Record<string, string> };
    draftFromSettings: (settings: unknown) => Record<string, unknown>;
  };
  const clientsMod = (await import(new URL("../../web/render-clients.js", import.meta.url).href)) as {
    formatCheckLabel: (item: Record<string, unknown>) => string;
    formatCheckDetail: (item: Record<string, unknown>) => string;
  };
  const accountsMod = (await import(new URL("../../web/render-accounts.js", import.meta.url).href)) as {
    formatRowBannerText: (banner: { alias: string; actionKey: string } | null) => string;
  };

  i18n.setLocale("ko", { persist: false });
  const reserveField = settingsMod.NUMBER_FIELDS.find((f) => f.key === "reservePct");
  assert.ok(reserveField);
  assert.equal(settingsMod.validateSettingsFieldKey(reserveField, "999"), "settings.fieldReserveErr");
  const draft = settingsMod.draftFromSettings(null) as Record<string, string>;
  draft.reservePct = "999";
  const validation = settingsMod.validateSettingsDraft(draft);
  assert.equal(validation.valid, false);
  assert.equal(validation.errors.reservePct, "settings.fieldReserveErr");
  assert.equal(/[가-힣]/u.test(validation.errors.reservePct), false);
  assert.equal(/[가-힣]/u.test(i18n.t(validation.errors.reservePct)), true);

  const probes: Array<Record<string, unknown>> = [
    { kind: "health", ok: true, status: 200, timedOut: false, thrown: false, version: "0.5.0" },
    { kind: "models", ok: true, status: 200, timedOut: false, thrown: false, modelsCount: 4 },
    { kind: "acp", ok: true, status: 200, timedOut: false, thrown: false, policy: "auto", reason: null },
    { kind: "acp", ok: false, status: 200, timedOut: false, thrown: false, policy: null, reason: "no_accounts" },
    { kind: "health", ok: false, status: 0, timedOut: true, thrown: false },
    { kind: "models", ok: false, status: 401, timedOut: false, thrown: false },
    { kind: "acp", ok: false, status: 0, timedOut: false, thrown: true },
  ];
  for (const item of probes) {
    assert.equal(/[가-힣]/u.test(clientsMod.formatCheckDetail(item)), true, `Expected Korean detail for ${JSON.stringify(item)}`);
  }
  assert.equal(/[가-힣]/u.test(clientsMod.formatCheckLabel(probes[2])), true);

  const reorderBanner = { alias: "primary-mac", actionKey: "account.actionReorder" };
  const pauseBanner = { alias: "secondary-work", actionKey: "account.actionPause" };
  assert.equal(/[가-힣]/u.test(accountsMod.formatRowBannerText(reorderBanner)), true);
  assert.equal(/[가-힣]/u.test(accountsMod.formatRowBannerText(pauseBanner)), true);

  i18n.setLocale("en", { persist: false });
  assert.equal(/[가-힣]/u.test(i18n.t(validation.errors.reservePct)), false);
  assert.match(i18n.t(validation.errors.reservePct), /0.*100/u);

  for (const item of probes) {
    assert.equal(/[가-힣]/u.test(clientsMod.formatCheckLabel(item)), false);
    assert.equal(/[가-힣]/u.test(clientsMod.formatCheckDetail(item)), false);
  }
  assert.equal(clientsMod.formatCheckLabel(probes[0]), "GET /health");
  assert.equal(clientsMod.formatCheckLabel(probes[1]), "GET /v1/models");
  assert.match(clientsMod.formatCheckDetail(probes[0]), /0\.5\.0/u);
  assert.match(clientsMod.formatCheckDetail(probes[1]), /4/u);
  assert.equal(/[가-힣]/u.test(accountsMod.formatRowBannerText(reorderBanner)), false);
  assert.equal(/[가-힣]/u.test(accountsMod.formatRowBannerText(pauseBanner)), false);
  assert.match(accountsMod.formatRowBannerText(reorderBanner), /primary-mac/u);
  assert.match(accountsMod.formatRowBannerText(pauseBanner), /secondary-work/u);
  assert.equal(accountsMod.formatRowBannerText(null), "");
});

test("Round 2 regression: clicking active language button with ?lang= persists locale and clears query param", async () => {
  await withMockBrowser({ search: "?lang=en#settings", stored: "ko", navLang: "ko-KR" }, async (ctx) => {
    const prevHistory = Object.getOwnPropertyDescriptor(globalThis, "history");
    const prevNode = Object.getOwnPropertyDescriptor(globalThis, "Node");
    let replacedUrl: string | null = null;
    class MockNode {
      tagName: string;
      attrs: Record<string, unknown> = {};
      children: unknown[] = [];
      className = "";
      textContent = "";
      dataset: Record<string, string> = {};
      style: Record<string, unknown> = {};
      handlers: Record<string, () => void> = {};
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      append(...items: unknown[]) {
        this.children.push(...items);
      }
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      }
      addEventListener(type: string, cb: () => void) {
        this.handlers[type] = cb;
      }
    }
    const mockLocation = {
      href: "http://127.0.0.1:2466/?lang=en#settings",
      get search() {
        return new URL(this.href).search;
      },
    };
    Object.defineProperty(globalThis, "Node", { configurable: true, value: MockNode });
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: mockLocation,
    });
    Object.defineProperty(globalThis, "history", {
      configurable: true,
      value: {
        replaceState(_state: unknown, _title: string, url: string) {
          replacedUrl = url;
          mockLocation.href = `http://127.0.0.1:2466${url}`;
        },
      },
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        documentElement: ctx.docEl,
        querySelector: () => null,
        createElement: (tag: string) => new MockNode(tag),
        createElementNS: (_ns: string, tag: string) => new MockNode(tag),
        createTextNode: (text: string) => ({ text }),
      },
    });
    try {
      const i18n = await loadFreshI18n();
      assert.equal(i18n.initLocale(), "en");
      assert.equal(i18n.hasQueryLocaleOverride(), true);
      const prefsMod = (await import(`${new URL("../../web/render-preferences.js", import.meta.url).href}?t=${Date.now()}-${importCounter}`)) as {
        buildPreferencesSection: () => unknown;
      };
      const root = prefsMod.buildPreferencesSection();
      const findLangBtn = (node: unknown, target: string): { handlers: { click?: () => void } } | null => {
        if (!node || typeof node !== "object") return null;
        const rec = node as { dataset?: { langOption?: string }; handlers?: { click?: () => void }; children?: unknown[] };
        if (rec.dataset?.langOption === target) return { handlers: rec.handlers ?? {} };
        for (const child of rec.children ?? []) {
          const found = findLangBtn(child, target);
          if (found) return found;
        }
        return null;
      };
      const enBtn = findLangBtn(root, "en");
      assert.ok(enBtn?.handlers.click);
      enBtn.handlers.click();
      assert.deepEqual(ctx.storageWrites, [["agy-gateway-lang", "en"]]);
      assert.equal(replacedUrl, "/#settings");
    } finally {
      if (prevNode) Object.defineProperty(globalThis, "Node", prevNode);
      else delete (globalThis as Record<string, unknown>).Node;
      if (prevHistory) Object.defineProperty(globalThis, "history", prevHistory);
      else delete (globalThis as Record<string, unknown>).history;
    }
  });
});

test("settings validation, row banners, apiTest checks, and query locale clicks stay locale-safe", async () => {
  const i18n = (await import(i18nUrl)) as I18nModule;
  const settingsUrl = new URL("../../web/render-settings.js", import.meta.url).href;
  const settingsMod = (await import(settingsUrl)) as {
    NUMBER_FIELDS: Array<{ key: string; errorKey: string; min: number; max: number }>;
    draftFromSettings: (settings: null) => Record<string, string | boolean>;
    validateSettingsFieldKey: (field: { key: string; errorKey: string; min: number; max: number }, rawValue: string) => string;
    validateSettingsField: (field: { key: string; errorKey: string; min: number; max: number }, rawValue: string) => string;
    validateSettingsDraft: (draft: Record<string, string | boolean>) => { valid: boolean; errors: Record<string, string> };
  };

  const reserveField = settingsMod.NUMBER_FIELDS.find((f) => f.key === "reservePct");
  assert.ok(reserveField);
  const badDraft = settingsMod.draftFromSettings(null);
  badDraft.reservePct = "999";

  i18n.setLocale("ko", { persist: false });
  assert.equal(settingsMod.validateSettingsFieldKey(reserveField, "999"), "settings.fieldReserveErr");
  assert.deepEqual(settingsMod.validateSettingsDraft(badDraft), {
    valid: false,
    errors: { reservePct: "settings.fieldReserveErr" },
  });
  const koMsg = settingsMod.validateSettingsField(reserveField, "999");
  assert.match(koMsg, /[가-힣]/u);

  i18n.setLocale("en", { persist: false });
  assert.equal(settingsMod.validateSettingsFieldKey(reserveField, "999"), "settings.fieldReserveErr");
  assert.deepEqual(settingsMod.validateSettingsDraft(badDraft), {
    valid: false,
    errors: { reservePct: "settings.fieldReserveErr" },
  });
  const enMsg = settingsMod.validateSettingsField(reserveField, "999");
  assert.equal(/[가-힣]/u.test(enMsg), false);
  assert.notEqual(enMsg, koMsg);

  const accountsActions = readFileSync(new URL("accounts-actions.js", webDirUrl), "utf8");
  assert.doesNotMatch(accountsActions, /store\.rowBanner\s*=\s*\{[^}]*\btext\s*:/u);
  assert.match(accountsActions, /store\.rowBanner\s*=\s*\{[^}]*\bactionKey\b/u);

  const appJs = readFileSync(new URL("app.js", webDirUrl), "utf8");
  assert.doesNotMatch(appJs, /measureCheck\(/u);
  assert.match(appJs, /measureProbe\("health"/u);
  assert.match(appJs, /measureProbe\("models"/u);
  assert.match(appJs, /measureProbe\("acp"/u);

  const prefsJs = readFileSync(new URL("render-preferences.js", webDirUrl), "utf8");
  assert.match(prefsJs, /getLocale\(\) !== opt\.key \|\| hadQueryOverride/u);
});

test("web/ and README.md contain zero private harness references", () => {
  const forbidden = /pas[e]o|antigravity[-]pool/iu;
  const targets: Array<{ label: string; content: string }> = [
    ...readdirSync(webDirUrl)
      .filter((name) => name.endsWith(".js") || name.endsWith(".html") || name.endsWith(".css"))
      .map((name) => ({ label: `web/${name}`, content: readFileSync(new URL(name, webDirUrl), "utf8") })),
    { label: "README.md", content: readFileSync(new URL("../../README.md", import.meta.url), "utf8") },
  ];
  const offenders: string[] = [];
  for (const target of targets) {
    target.content.split("\n").forEach((line, idx) => {
      if (forbidden.test(line)) {
        offenders.push(`${target.label}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `Found forbidden private harness references:\n${offenders.join("\n")}`);
});
