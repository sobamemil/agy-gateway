import type { RoutingPolicy, Settings } from "./types.js";

const SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "strategy",
  "reservePct",
  "maxConcurrentPerAccount",
  "defaultCooldownMin",
  "usagePollIntervalSec",
  "preferEarlierReset",
  "stickyCacheEnabled",
  "stickyCacheTtlMin",
  "warmServerEnabled",
  "streamIdleTimeoutSec",
]);
const ALLOWED_PROXY_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const MAX_ALIAS_CHARACTERS = 40;
const MIN_RESERVE_PCT = 0;
const MAX_RESERVE_PCT = 100;
const MIN_CONCURRENT_PER_ACCOUNT = 1;
const MAX_CONCURRENT_PER_ACCOUNT = 20;
const MIN_COOLDOWN_MINUTES = 1;
const MAX_COOLDOWN_MINUTES = 1440;
const MIN_POLL_INTERVAL_SECONDS = 5;
const MAX_POLL_INTERVAL_SECONDS = 3600;
const MIN_STICKY_TTL_MINUTES = 5;
const MAX_STICKY_TTL_MINUTES = 240;
const MIN_STREAM_IDLE_TIMEOUT_SECONDS = 30;
const MAX_STREAM_IDLE_TIMEOUT_SECONDS = 1800;

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateNumberInRange(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
  integerOnly: boolean,
): ValidationResult<number> {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, error: `${name} must be a finite number.` };
  }
  if (integerOnly && !Number.isInteger(value)) {
    return { ok: false, error: `${name} must be an integer.` };
  }
  if (value < minimum || value > maximum) {
    return { ok: false, error: `${name} must be between ${minimum} and ${maximum}.` };
  }
  return { ok: true, value };
}

function validateStrategy(value: unknown): ValidationResult<RoutingPolicy> {
  if (value === "auto" || value === "fill_first" || value === "reset_drain" || value === "highest_remaining") {
    return { ok: true, value };
  }
  return { ok: false, error: "strategy must be auto, fill_first, reset_drain, or highest_remaining." };
}

function validateBoolean(value: unknown, name: string): ValidationResult<boolean> {
  if (typeof value !== "boolean") {
    return { ok: false, error: `${name} must be a boolean.` };
  }
  return { ok: true, value };
}

function patchNumber(
  patch: Record<string, unknown>,
  key: string,
  current: number,
  minimum: number,
  maximum: number,
): ValidationResult<number> {
  return patch[key] === undefined
    ? { ok: true, value: current }
    : validateNumberInRange(patch[key], key, minimum, maximum, true);
}

function patchBoolean(
  patch: Record<string, unknown>,
  key: string,
  current: boolean,
): ValidationResult<boolean> {
  return patch[key] === undefined ? { ok: true, value: current } : validateBoolean(patch[key], key);
}

function patchStrategy(patch: Record<string, unknown>, current: RoutingPolicy): ValidationResult<RoutingPolicy> {
  return patch.strategy === undefined ? { ok: true, value: current } : validateStrategy(patch.strategy);
}

/** Validate a partial settings patch and return a complete immutable Settings object. */
export function validateSettingsPatch(current: Settings, patch: unknown): ValidationResult<Settings> {
  if (!isRecord(patch)) {
    return { ok: false, error: "Settings payload must be a JSON object." };
  }
  const unknownKey = Object.keys(patch).find((key) => !SETTINGS_KEYS.has(key));
  if (unknownKey !== undefined) {
    return { ok: false, error: `Unknown settings key: ${unknownKey}` };
  }
  const strategy = patchStrategy(patch, current.strategy);
  if (!strategy.ok) {
    return strategy;
  }
  const reservePct =
    patch.reservePct === undefined
      ? { ok: true as const, value: current.reservePct }
      : validateNumberInRange(patch.reservePct, "reservePct", MIN_RESERVE_PCT, MAX_RESERVE_PCT, false);
  if (!reservePct.ok) {
    return reservePct;
  }
  const numeric = {
    maxConcurrentPerAccount: patchNumber(patch, "maxConcurrentPerAccount", current.maxConcurrentPerAccount, MIN_CONCURRENT_PER_ACCOUNT, MAX_CONCURRENT_PER_ACCOUNT),
    defaultCooldownMin: patchNumber(patch, "defaultCooldownMin", current.defaultCooldownMin, MIN_COOLDOWN_MINUTES, MAX_COOLDOWN_MINUTES),
    usagePollIntervalSec: patchNumber(patch, "usagePollIntervalSec", current.usagePollIntervalSec, MIN_POLL_INTERVAL_SECONDS, MAX_POLL_INTERVAL_SECONDS),
    stickyCacheTtlMin: patchNumber(patch, "stickyCacheTtlMin", current.stickyCacheTtlMin, MIN_STICKY_TTL_MINUTES, MAX_STICKY_TTL_MINUTES),
    streamIdleTimeoutSec: patchNumber(patch, "streamIdleTimeoutSec", current.streamIdleTimeoutSec, MIN_STREAM_IDLE_TIMEOUT_SECONDS, MAX_STREAM_IDLE_TIMEOUT_SECONDS),
  };
  for (const result of Object.values(numeric)) {
    if (!result.ok) {
      return result;
    }
  }
  const flags = {
    preferEarlierReset: patchBoolean(patch, "preferEarlierReset", current.preferEarlierReset),
    stickyCacheEnabled: patchBoolean(patch, "stickyCacheEnabled", current.stickyCacheEnabled),
    warmServerEnabled: patchBoolean(patch, "warmServerEnabled", current.warmServerEnabled),
  };
  for (const result of Object.values(flags)) {
    if (!result.ok) {
      return result;
    }
  }
  return {
    ok: true,
    value: {
      strategy: strategy.value,
      reservePct: reservePct.value,
      maxConcurrentPerAccount: unwrapValidated(numeric.maxConcurrentPerAccount),
      defaultCooldownMin: unwrapValidated(numeric.defaultCooldownMin),
      usagePollIntervalSec: unwrapValidated(numeric.usagePollIntervalSec),
      preferEarlierReset: unwrapValidated(flags.preferEarlierReset),
      stickyCacheEnabled: unwrapValidated(flags.stickyCacheEnabled),
      stickyCacheTtlMin: unwrapValidated(numeric.stickyCacheTtlMin),
      warmServerEnabled: unwrapValidated(flags.warmServerEnabled),
      streamIdleTimeoutSec: unwrapValidated(numeric.streamIdleTimeoutSec),
    },
  };
}

function unwrapValidated<T>(result: ValidationResult<T>): T {
  return result.ok ? result.value : (undefined as T);
}

export function validateAlias(value: unknown): ValidationResult<string> {
  if (typeof value !== "string") {
    return { ok: false, error: "alias must be a string." };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "alias is required." };
  }
  if ([...trimmed].length > MAX_ALIAS_CHARACTERS) {
    return { ok: false, error: `alias must be at most ${MAX_ALIAS_CHARACTERS} characters.` };
  }
  if (/[\p{Cc}\p{Cf}]/u.test(trimmed)) {
    return { ok: false, error: "alias must not contain control characters." };
  }
  return { ok: true, value: trimmed };
}

/** Empty / null clears the proxy. Only explicit proxy schemes are accepted. */
export function validateProxyUrl(value: unknown): ValidationResult<string | null> {
  if (value === null || value === undefined || value === "") {
    return { ok: true, value: null };
  }
  if (typeof value !== "string") {
    return { ok: false, error: "proxyUrl must be a string or null." };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  const parsed = parseUrl(trimmed);
  if (!parsed.ok) {
    return { ok: false, error: "proxyUrl must be a valid URL." };
  }
  const url = parsed.value;
  if (!ALLOWED_PROXY_PROTOCOLS.has(url.protocol)) {
    return { ok: false, error: "proxyUrl protocol must be http, https, socks5, or socks5h." };
  }
  if (url.hostname.length === 0) {
    return { ok: false, error: "proxyUrl must include a hostname." };
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return { ok: false, error: "proxyUrl must not include query parameters or hash fragments." };
  }
  return { ok: true, value: url.toString() };
}

function parseUrl(value: string): ValidationResult<URL> {
  try {
    return { ok: true, value: new URL(value) };
  } catch {
    return { ok: false, error: "invalid URL" };
  }
}
