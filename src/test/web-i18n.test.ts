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
