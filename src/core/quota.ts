import { redactAndTrim, redactSecrets, truncateCodePoints } from "./redact.js";
import type {
  AgyErrorClassification,
  AgyErrorKind,
  QuotaSnapshot,
  QuotaWindow,
  ResolvedBucket,
  RoutingBucket,
} from "./types.js";

export const QUOTA_BUCKET_IDS = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"] as const;
type QuotaBucketId = (typeof QUOTA_BUCKET_IDS)[number];

const QUOTA_BUCKET_ID_SET: ReadonlySet<string> = new Set<string>(QUOTA_BUCKET_IDS);
const PERCENT_SCALE = 100;
const PERCENT_DECIMALS = 2;
const DISABLED_QUOTA_WINDOW: QuotaWindow = { remainingPct: 0, resetAt: null, disabled: true };

export type QuotaParseResult =
  | { readonly ok: true; readonly snapshot: QuotaSnapshot }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isQuotaBucketId(value: string): value is QuotaBucketId {
  return QUOTA_BUCKET_ID_SET.has(value);
}

function normalizeResetTime(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) {
    return null;
  }
  return value;
}

function parseBucket(raw: unknown): QuotaWindow | string {
  if (!isRecord(raw)) {
    return "bucket is not an object";
  }
  const fraction = raw.remaining_fraction;
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    return "remaining_fraction must be a finite number between 0 and 1";
  }
  const percent = Number((fraction * PERCENT_SCALE).toFixed(PERCENT_DECIMALS));
  return {
    remainingPct: percent,
    resetAt: normalizeResetTime(raw.reset_time),
    disabled: raw.disabled === true,
  };
}

function collectBuckets(groups: readonly unknown[]): Record<QuotaBucketId, QuotaWindow> | string {
  const collected = new Map<QuotaBucketId, QuotaWindow>();
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) {
      continue;
    }
    for (const rawBucket of group.buckets) {
      if (!isRecord(rawBucket) || typeof rawBucket.id !== "string") {
        continue;
      }
      const bucketId = rawBucket.id;
      if (!isQuotaBucketId(bucketId)) {
        continue;
      }
      if (collected.has(bucketId)) {
        return `duplicate quota bucket: ${bucketId}`;
      }
      const parsed = parseBucket(rawBucket);
      if (typeof parsed === "string") {
        return `invalid quota bucket ${bucketId}: ${parsed}`;
      }
      collected.set(bucketId, parsed);
    }
  }
  const geminiWeekly = collected.get("gemini-weekly");
  if (geminiWeekly === undefined) {
    return "missing quota bucket: gemini-weekly";
  }
  const thirdParty5h = collected.get("3p-5h");
  const thirdPartyWeekly = collected.get("3p-weekly");
  if (thirdParty5h !== undefined && thirdPartyWeekly === undefined) {
    return "missing quota bucket: 3p-weekly";
  }
  return {
    "gemini-5h": collected.get("gemini-5h") ?? DISABLED_QUOTA_WINDOW,
    "gemini-weekly": geminiWeekly,
    "3p-5h": thirdParty5h ?? DISABLED_QUOTA_WINDOW,
    "3p-weekly": thirdPartyWeekly ?? DISABLED_QUOTA_WINDOW,
  };
}

/**
 * Pure parser for `agy usage --json`.
 * Requires `gemini-weekly`; omitted `gemini-5h` or omitted `3p-*` windows (such as Business Team or Starter tiers)
 * are represented as disabled windows so Gemini routing stays active while unsupported 3P buckets are skipped.
 */
export function parseUsagePayload(payload: unknown, nowMs: number): QuotaParseResult {
  if (!isRecord(payload)) {
    return { ok: false, error: "usage payload is not an object" };
  }
  const command = payload.command;
  const data = isRecord(command) ? command.data : undefined;
  const groups = isRecord(data) ? data.groups : undefined;
  if (!Array.isArray(groups)) {
    return { ok: false, error: "usage payload is missing command.data.groups" };
  }
  const buckets = collectBuckets(groups);
  if (typeof buckets === "string") {
    return { ok: false, error: buckets };
  }
  return {
    ok: true,
    snapshot: {
      gemini5h: buckets["gemini-5h"],
      geminiWeekly: buckets["gemini-weekly"],
      thirdParty5h: buckets["3p-5h"],
      thirdPartyWeekly: buckets["3p-weekly"],
      fetchedAt: new Date(nowMs).toISOString(),
    },
  };
}

export function parseUsageJson(raw: string, nowMs: number = Date.now()): QuotaParseResult {
  const parsed = attemptJsonParse(raw);
  if (!parsed.ok) {
    return { ok: false, error: `usage output is not valid JSON: ${parsed.error}` };
  }
  return parseUsagePayload(parsed.value, nowMs);
}

function attemptJsonParse(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch (error) {
    const message = error instanceof Error ? error.message : "parse failure";
    return { ok: false, error: redactAndTrim(message, 160) };
  }
}

/** Pure model-to-quota-bucket classifier. Unknown models default to the Gemini bucket. */
export function classifyModelBucket(model: string): ResolvedBucket {
  const normalized = model.trim().toLowerCase();
  const lastSegment = normalized.includes("/") ? normalized.slice(normalized.lastIndexOf("/") + 1) : normalized;
  if (lastSegment.startsWith("claude-") || lastSegment.startsWith("gpt-")) {
    return "3p";
  }
  return "gemini";
}

export function resolveRoutingBucket(bucket: RoutingBucket, model: string | null): ResolvedBucket {
  switch (bucket) {
    case "gemini":
    case "3p":
      return bucket;
    case "auto": {
      return model !== null && model.trim().length > 0 ? classifyModelBucket(model) : "gemini";
    }
  }
}

const TOS_PATTERN = /TOS_VIOLATION|terms[ _-]of[ _-]service|\btos[_ -]violation\b/i;
const VALIDATION_PATTERN = /VALIDATION_REQUIRED|validation[_ -]required|account verification required/i;
const RATE_LIMIT_PATTERN =
  /\b429\b|rate[ _-]?limit|quota[ _-]?(?:exhausted|exceeded|reached)|resource[ _-]?exhausted|too many requests|usage[ _-]+limit|hit your (?:weekly|5-hour|five hour|usage) limit|weekly limit/i;
const AUTHENTICATION_PATTERN =
  /\b401\b|not (?:signed|logged) in|login required|unauthenticated|authentication (?:failed|required)|invalid credentials|invalid_grant|token expired|please (?:sign|log) in/i;
const REAUTHENTICATE_PATTERN = /re-?authenticate/i;
const CONCRETE_TRANSPORT_PATTERN =
  /no such host|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNABORTED|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|dial tcp|TLS handshake timeout|socket hang up|network is unreachable|temporary failure in name resolution|connection reset by peer|timed? ?out|\bEOF\b/i;
const TRANSIENT_PATTERN =
  /\b(?:408|500|502|503|504)\b|temporarily unavailable|service unavailable|overloaded|try again|internal server error/i;

function classificationFor(kind: AgyErrorKind, summary: string): AgyErrorClassification {
  switch (kind) {
    case "rate_limit": {
      return { kind, failoverEligible: true, cooldownEligible: true, summary };
    }
    case "authentication": {
      return { kind, failoverEligible: true, cooldownEligible: false, summary };
    }
    case "transient": {
      return { kind, failoverEligible: true, cooldownEligible: false, summary };
    }
    case "tos_violation":
    case "validation_required":
    case "unknown": {
      return { kind, failoverEligible: false, cooldownEligible: false, summary };
    }
  }
}

/** Preserve the already-classified kind without re-inspecting truncated summaries. */
export function failoverEligibleForKind(kind: AgyErrorKind): boolean {
  switch (kind) {
    case "rate_limit":
    case "authentication":
    case "transient": {
      return true;
    }
    case "tos_violation":
    case "validation_required":
    case "unknown": {
      return false;
    }
  }
}

/** Pure classifier for stderr, CLI error messages, and failed stream results. */
export function classifyAgyError(rawText: string, exitCode: number | null = null): AgyErrorClassification {
  const redacted = redactSecrets(rawText);
  const summary = truncateCodePoints(redacted, 400);
  const fallbackSummary = summary.length > 0 ? summary : `agy exited with code ${exitCode ?? "unknown"}`;
  if (TOS_PATTERN.test(redacted)) {
    return classificationFor("tos_violation", fallbackSummary);
  }
  if (VALIDATION_PATTERN.test(redacted)) {
    return classificationFor("validation_required", fallbackSummary);
  }
  if (RATE_LIMIT_PATTERN.test(redacted)) {
    return classificationFor("rate_limit", fallbackSummary);
  }
  if (AUTHENTICATION_PATTERN.test(redacted)) {
    return classificationFor("authentication", fallbackSummary);
  }
  if (CONCRETE_TRANSPORT_PATTERN.test(redacted)) {
    return classificationFor("transient", fallbackSummary);
  }
  if (REAUTHENTICATE_PATTERN.test(redacted)) {
    return classificationFor("authentication", fallbackSummary);
  }
  if (TRANSIENT_PATTERN.test(redacted)) {
    return classificationFor("transient", fallbackSummary);
  }
  return classificationFor("unknown", fallbackSummary);
}
