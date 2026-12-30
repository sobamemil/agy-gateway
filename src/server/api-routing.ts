import type { IncomingMessage, ServerResponse } from "node:http";
import { validateModelName } from "../core/openai-format.js";
import { resolveRoutingBucket } from "../core/quota.js";
import { hasProxyAuth, maskProxyUrl, redactAndTrim } from "../core/redact.js";
import { selectAccount } from "../core/router.js";
import type { Account, AttemptError, ResolvedBucket, RoutingBucket, Settings } from "../core/types.js";
import { isSafeConversationId, resolveSessionOwner } from "./acp-session-owner.js";
import { applyAttemptFailure } from "./chat-outcomes.js";
import { isLoopbackHost } from "./bind.js";
import type { GatewayContext } from "./context.js";
import {
  isRecord,
  newIdentifier,
  readJsonBody,
  sendError,
  sendJson,
  sendMethodNotAllowed,
} from "./http-util.js";

const SELECT_METHODS = ["GET", "POST"] as const;
const EVENT_METHODS = ["POST"] as const;
const EVENT_BODY_LIMIT_BYTES = 65_536;
const NO_ATTEMPT_ERRORS: readonly AttemptError[] = [];
const BUCKETS: ReadonlySet<string> = new Set(["auto", "gemini", "3p"]);
const ACP_START_EVENTS: ReadonlySet<string> = new Set(["session_start", "start"]);
const ACP_END_EVENTS: ReadonlySet<string> = new Set(["session_end", "end"]);
const ACP_EXIT_EVENTS: ReadonlySet<string> = new Set(["exit_status", "exit"]);
const ACP_RELEASE_EVENTS: ReadonlySet<string> = new Set(["session_release", "release", "cancel"]);
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

function isRoutingBucket(value: string): value is RoutingBucket {
  return BUCKETS.has(value);
}

function hasRequestBody(req: IncomingMessage): boolean {
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string" && contentLength.trim().length > 0) {
    return !/^0+$/u.test(contentLength.trim());
  }
  const transferEncoding = req.headers["transfer-encoding"];
  return typeof transferEncoding === "string" && transferEncoding.trim().length > 0;
}

function isLocalClientRequest(req: IncomingMessage): boolean {
  if (req.headers["x-forwarded-for"] !== undefined || req.headers.forwarded !== undefined) {
    return false;
  }
  const rawAddress = req.socket?.remoteAddress;
  if (typeof rawAddress !== "string" || rawAddress.trim().length === 0) {
    return false;
  }
  const normalized = rawAddress.trim().replace(/^::ffff:/iu, "");
  return isLoopbackHost(normalized);
}

function parseOptionalPid(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^[0-9]+$/u.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseSessionId(raw: unknown): string | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    return "invalid";
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return SESSION_ID_PATTERN.test(trimmed) ? trimmed : "invalid";
}

interface ParsedSelectRequest {
  readonly excludeAccountIds: ReadonlySet<string>;
  readonly rawBucket: string;
  readonly rawModel: string | null;
  readonly interfaceName: string;
  readonly reserve: boolean;
  readonly sessionId: string | null;
  readonly resumeSessionId: string | null;
  readonly currentAccountId: string | null;
  readonly pid: number | null;
}

function parseResumeSessionId(raw: unknown): string | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    return "invalid";
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return isSafeConversationId(trimmed) ? trimmed : "invalid";
}

function parseOptionalAccountId(raw: unknown): string | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    return "invalid";
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    return "invalid";
  }
  return trimmed;
}

async function parseSelectRequest(
  ctx: GatewayContext,
  req: IncomingMessage,
  url: URL,
): Promise<{ readonly ok: true; readonly value: ParsedSelectRequest } | { readonly ok: false; readonly status: number; readonly error: string; readonly code: string }> {
  let body: Record<string, unknown> = {};
  if (req.method === "POST" && hasRequestBody(req)) {
    const parsed = await readJsonBody(req, EVENT_BODY_LIMIT_BYTES);
    if (!parsed.ok) {
      return { ok: false, status: parsed.status, error: parsed.error, code: "invalid_body" };
    }
    if (!isRecord(parsed.value)) {
      return { ok: false, status: 400, error: "Select body must be a JSON object.", code: "invalid_body" };
    }
    body = parsed.value;
  }
  const excluded = body.excludeAccountIds === undefined ? [] : body.excludeAccountIds;
  if (!Array.isArray(excluded) || excluded.length > 20 ||
      !excluded.every((id: unknown) => typeof id === "string" && id.trim().length > 0 && id.length <= 128)) {
    return { ok: false, status: 400, error: "Expected up to 20 nonempty account IDs.", code: "invalid_exclusions" };
  }
  const excludeAccountIds = new Set(excluded.map((id: string) => id.trim()));
  const bodyBucket = typeof body.bucket === "string" ? body.bucket : null;
  const rawBucket = bodyBucket ?? url.searchParams.get("bucket") ?? "auto";
  if (!isRoutingBucket(rawBucket)) {
    return { ok: false, status: 400, error: "bucket must be auto, gemini, or 3p.", code: "invalid_bucket" };
  }
  const bodyModel = typeof body.model === "string" ? body.model : null;
  const rawModel = bodyModel ?? url.searchParams.get("model");
  let model: string | null = null;
  if (rawModel !== null && rawModel.trim().length > 0) {
    const validated = validateModelName(rawModel);
    if (!validated.ok) {
      return { ok: false, status: 400, error: validated.error, code: "invalid_model" };
    }
    model = validated.value;
  }
  const bodyInterface = typeof body.interface === "string" ? body.interface.trim() : "";
  const interfaceName = bodyInterface || url.searchParams.get("interface")?.trim() || "rest";
  const reserveParam = url.searchParams.get("reserve");
  if (req.method === "GET" && (reserveParam === "1" || reserveParam === "true")) {
    return { ok: false, status: 400, error: "reserve requires POST /api/router/select.", code: "invalid_method" };
  }
  const reserveFlag =
    req.method === "POST" &&
    (body.reserve === true || reserveParam === "1" || reserveParam === "true");
  const rawSession = body.sessionId ?? url.searchParams.get("sessionId");
  const sessionId = parseSessionId(rawSession);
  if (sessionId === "invalid") {
    return { ok: false, status: 400, error: "sessionId is invalid.", code: "invalid_session" };
  }
  const rawResumeSession = body.resumeSessionId ?? url.searchParams.get("resumeSessionId");
  const resumeSessionId = parseResumeSessionId(rawResumeSession);
  if (resumeSessionId === "invalid") {
    return { ok: false, status: 400, error: "resumeSessionId is invalid.", code: "invalid_resume_session" };
  }
  const rawCurrentAccount = body.currentAccountId ?? url.searchParams.get("currentAccountId");
  const currentAccountId = parseOptionalAccountId(rawCurrentAccount);
  if (currentAccountId === "invalid") {
    return { ok: false, status: 400, error: "currentAccountId is invalid.", code: "invalid_current_account" };
  }
  const pid =
    !ctx.config.allowNonLoopback && isLocalClientRequest(req)
      ? parseOptionalPid(body.pid ?? url.searchParams.get("pid"))
      : null;
  const reserve = reserveFlag || (req.method === "POST" && sessionId !== null);
  return {
    ok: true,
    value: { rawBucket, rawModel: model, interfaceName, reserve, sessionId, resumeSessionId, currentAccountId, pid, excludeAccountIds },
  };
}

function maskAccountPayload(account: Account) {
  return {
    ...account,
    proxyUrl: maskProxyUrl(account.proxyUrl),
    hasProxyAuth: hasProxyAuth(account.proxyUrl),
  };
}

function handleResumeSelect(
  ctx: GatewayContext,
  res: ServerResponse,
  parsed: ParsedSelectRequest,
  resolvedBucket: ResolvedBucket,
  settings: Settings,
  nowMs: number,
): void {
  const { resumeSessionId, currentAccountId, interfaceName, reserve, sessionId, pid, excludeAccountIds } = parsed;
  const resolved = resolveSessionOwner({
    accounts: ctx.store.listAccounts(),
    resumeSessionId: resumeSessionId!,
    currentAccountId,
    excludeAccountIds,
    bucket: resolvedBucket,
    nowMs,
  });
  if (!resolved.ok) {
    sendJson(res, 200, {
      ok: false,
      reason: resolved.reason,
      retryAfterMs: resolved.retryAfterMs,
      detail: resolved.detail,
      interface: interfaceName,
      bucket: resolvedBucket,
      policy: settings.strategy,
    });
    return;
  }
  if (resolved.alreadySelected) {
    sendJson(res, 200, {
      ok: true,
      alreadySelected: true,
      reason: "session_owner_current",
      bucket: resolvedBucket,
      effectiveRemainingPct: resolved.effectiveRemainingPct,
      unknownQuota: resolved.unknownQuota,
      account: maskAccountPayload(resolved.account),
      interface: interfaceName,
      policy: settings.strategy,
    });
    return;
  }
  const acp = interfaceName === "acp";
  let effectiveSessionId: string | null = null;
  if (reserve) {
    effectiveSessionId = sessionId ?? newIdentifier("acp-sess");
    const began = acp
      ? ctx.tracker.sessionAccountIdOf(effectiveSessionId, nowMs) === null &&
        ctx.tracker.beginSession(effectiveSessionId, resolved.account.id, nowMs, { pid })
      : ctx.tracker.begin(`acp:${effectiveSessionId}`, resolved.account.id, nowMs, { kind: "acp", pid });
    if (!began) {
      sendError(res, 409, "ACP session id is already reserved or completed.", "session_conflict");
      return;
    }
  }
  sendJson(res, 200, {
    ok: true,
    reason: "session_owner",
    bucket: resolvedBucket,
    effectiveRemainingPct: resolved.effectiveRemainingPct,
    unknownQuota: resolved.unknownQuota,
    account: maskAccountPayload(resolved.account),
    interface: interfaceName,
    policy: settings.strategy,
    ...(reserve ? { reserved: true, sessionId: effectiveSessionId } : {}),
  });
}

/**
 * GET /api/router/select?interface=acp&bucket=auto|gemini|3p[&model=...]
 * POST /api/router/select with { interface, bucket, sessionId, pid, reserve: true } atomically
 * selects and registers an ACP session before returning.
 */
export async function handleRouterSelect(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "POST") {
    sendMethodNotAllowed(res, SELECT_METHODS);
    return;
  }
  const parsed = await parseSelectRequest(ctx, req, url);
  if (!parsed.ok) {
    sendError(res, parsed.status, parsed.error, parsed.code);
    return;
  }
  const { rawBucket, rawModel, interfaceName, reserve, sessionId, resumeSessionId, pid, excludeAccountIds } = parsed.value;
  const resolvedBucket = resolveRoutingBucket(rawBucket as RoutingBucket, rawModel);
  const settings = ctx.store.getSettings();
  // Keep selection and registration synchronous so the next tab sees the updated load.
  const acp = interfaceName === "acp";
  const nowMs = ctx.clock();
  if (resumeSessionId !== null) {
    handleResumeSelect(ctx, res, parsed.value, resolvedBucket, settings, nowMs);
    return;
  }
  const selection = selectAccount({
    accounts: ctx.store.listAccounts(),
    activeConcurrency: ctx.tracker.snapshot(nowMs),
    softConcurrency: acp,
    openSessions: acp ? ctx.tracker.sessionSnapshot(nowMs) : undefined,
    bucket: resolvedBucket,
    policy: settings.strategy,
    reservePct: settings.reservePct,
    maxConcurrentPerAccount: settings.maxConcurrentPerAccount,
    nowMs,
    excludeAccountIds,
    preferEarlierReset: settings.preferEarlierReset,
  });
  if (selection.ok) {
    let effectiveSessionId: string | null = null;
    if (reserve) {
      effectiveSessionId = sessionId ?? newIdentifier("acp-sess");
      const began = acp
        ? ctx.tracker.sessionAccountIdOf(effectiveSessionId, nowMs) === null &&
          ctx.tracker.beginSession(effectiveSessionId, selection.account.id, nowMs, { pid })
        : ctx.tracker.begin(`acp:${effectiveSessionId}`, selection.account.id, nowMs, { kind: "acp", pid });
      if (!began) {
        sendError(res, 409, "ACP session id is already reserved or completed.", "session_conflict");
        return;
      }
    }
    sendJson(res, 200, {
      ...selection,
      account: maskAccountPayload(selection.account),
      interface: interfaceName,
      policy: settings.strategy,
      ...(reserve ? { reserved: true, sessionId: effectiveSessionId } : {}),
    });
    return;
  }
  sendJson(res, 200, {
    ok: false,
    reason: selection.reason,
    retryAfterMs: selection.retryAfterMs,
    detail: selection.detail,
    interface: interfaceName,
    bucket: resolvedBucket,
    policy: settings.strategy,
  });
}

function acpLogBase(ctx: GatewayContext, body: Record<string, unknown>, account: Account | null) {
  const model = typeof body.model === "string" && body.model.length > 0 ? body.model : null;
  const bucket = typeof body.bucket === "string" && body.bucket.length > 0 ? body.bucket : null;
  return {
    requestId: newIdentifier("acp"),
    timestamp: new Date(ctx.clock()).toISOString(),
    interface: "acp",
    model,
    bucket,
    accountId: account?.id ?? (typeof body.accountId === "string" ? body.accountId : null),
    accountAlias: account?.alias ?? null,
    httpStatus: null,
    latencyMs: null,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    failoverAttempts: 0,
    attemptErrors: NO_ATTEMPT_ERRORS,
  };
}

function stringField(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function handleSessionEvent(
  ctx: GatewayContext,
  req: IncomingMessage,
  event: string,
  body: Record<string, unknown>,
  res: ServerResponse,
): void {
  const accountId = stringField(body, "accountId");
  const sessionId = stringField(body, "sessionId");
  if (!accountId || !sessionId || !SESSION_ID_PATTERN.test(sessionId)) {
    sendError(res, 400, `${event} requires accountId and sessionId.`, "invalid_event");
    return;
  }
  const nowMs = ctx.clock();
  const pid = !ctx.config.allowNonLoopback && isLocalClientRequest(req) ? parseOptionalPid(body.pid) : null;
  const tracker = ctx.tracker;
  if (ACP_RELEASE_EVENTS.has(event)) {
    const owner = tracker.sessionAccountIdOf(sessionId, nowMs);
    if (owner !== null && owner !== accountId) {
      sendError(res, 409, "ACP session belongs to another account.", "session_conflict");
      return;
    }
    tracker.completeSession(sessionId, nowMs, accountId);
  } else if (ACP_START_EVENTS.has(event)) {
    if (!tracker.beginSession(sessionId, accountId, nowMs, { pid })) {
      sendError(res, 409, "ACP session is completed or bound to another account.", "session_conflict");
      return;
    }
  } else {
    if (!tracker.touchSession(sessionId, accountId, nowMs)) {
      sendError(res, 409, "No open ACP session for this account.", "session_conflict");
      return;
    }
    const key = `acp-turn:${sessionId}`;
    if (event === "turn_start") {
      tracker.begin(key, accountId, nowMs, { kind: "acp", pid });
    } else {
      tracker.end(key, accountId);
    }
  }
  sendJson(res, 202, { ok: true });
}

function handleAcpEnd(ctx: GatewayContext, body: Record<string, unknown>, res: ServerResponse): void {
  const sessionId = stringField(body, "sessionId");
  const accountId = stringField(body, "accountId");
  const nowMs = ctx.clock();
  if (sessionId !== null) {
    const existingAccountId = ctx.tracker.sessionAccountIdOf(sessionId, nowMs);
    if (existingAccountId !== null && (accountId === null || existingAccountId !== accountId)) {
      sendError(res, 409, "ACP session id is already bound to a different account.", "session_conflict");
      return;
    }
    if (!ctx.tracker.completeSession(sessionId, nowMs, accountId ?? undefined)) {
      sendJson(res, 202, { ok: true });
      return;
    }
  }
  const account = accountId === null ? null : ctx.store.getAccount(accountId);
  const exitCode = typeof body.exitCode === "number" && Number.isFinite(body.exitCode) ? Math.trunc(body.exitCode) : null;
  const durationMs =
    typeof body.durationMs === "number" && Number.isFinite(body.durationMs) && body.durationMs >= 0
      ? Math.trunc(body.durationMs)
      : null;
  const status = exitCode === 0 ? "success" : "error";
  const error = exitCode !== null && exitCode !== 0 ? `ACP exited with code ${exitCode}.` : null;
  const base = acpLogBase(ctx, body, account);
  ctx.store.addRequestLog({ ...base, status, latencyMs: durationMs, error });
  sendJson(res, 202, { ok: true });
}

function handleAccountError(ctx: GatewayContext, body: Record<string, unknown>, res: ServerResponse): void {
  const sessionId = stringField(body, "sessionId");
  const accountId = stringField(body, "accountId");
  const kind = body.errorKind;
  const attempts = body.failoverAttempts === undefined ? 0 : body.failoverAttempts;
  if (!sessionId || !SESSION_ID_PATTERN.test(sessionId) || !accountId ||
      typeof body.bucket !== "string" || !isRoutingBucket(body.bucket) ||
      (kind !== "authentication" && kind !== "rate_limit" && kind !== "transient" &&
       kind !== "tos_violation" && kind !== "validation_required" && kind !== "unknown") ||
      (body.error !== undefined && typeof body.error !== "string") ||
      (body.model !== undefined && (typeof body.model !== "string" || !validateModelName(body.model).ok)) ||
      (body.releaseSession !== undefined && typeof body.releaseSession !== "boolean") ||
      typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0) {
    sendError(res, 400, "Invalid ACP account failure.", "invalid_event");
    return;
  }
  const now = ctx.clock();
  const owner = ctx.tracker.sessionAccountIdOf(sessionId, now);
  if (owner !== null && owner !== accountId) {
    sendError(res, 409, "ACP session id is already bound to a different account.", "session_conflict");
    return;
  }
  if (body.releaseSession === false) {
    ctx.tracker.end(`acp-turn:${sessionId}`, accountId);
  } else if (!ctx.tracker.completeSession(sessionId, now, accountId)) {
    sendJson(res, 202, { ok: true });
    return;
  }
  const account = ctx.store.getAccount(accountId);
  const error = redactAndTrim(body.error ?? kind, 400);
  if (account && kind !== "transient" && kind !== "unknown") {
    const stateKind = kind === "validation_required" ? "tos_violation" : kind;
    applyAttemptFailure(ctx, account, stateKind, error, ctx.store.getSettings(), now);
    if (kind === "rate_limit") {
      void ctx.refresher.refreshAccount(accountId).catch(() => undefined);
    }
  }
  ctx.store.addRequestLog({
    ...acpLogBase(ctx, body, account), status: kind === "rate_limit" ? "rate_limited" : "error",
    error, failoverAttempts: attempts,
  });
  sendJson(res, 202, { ok: true });
}

/** ACP lifecycle telemetry and concurrency accounting. */
export async function handleAcpEvent(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, EVENT_METHODS);
    return;
  }
  const parsed = await readJsonBody(req, EVENT_BODY_LIMIT_BYTES);
  if (!parsed.ok) {
    sendError(res, parsed.status, parsed.error, "invalid_body");
    return;
  }
  if (!isRecord(parsed.value)) {
    sendError(res, 400, "Event body must be a JSON object.", "invalid_event");
    return;
  }
  const event = stringField(parsed.value, "event");
  if (event === null) {
    sendError(res, 400, "event is required.", "invalid_event");
    return;
  }
  if (event === "account_error") {
    handleAccountError(ctx, parsed.value, res);
    return;
  }
  if (ACP_START_EVENTS.has(event) || ACP_RELEASE_EVENTS.has(event) || event === "turn_start" || event === "turn_end") {
    handleSessionEvent(ctx, req, event, parsed.value, res);
    return;
  }
  if (ACP_END_EVENTS.has(event) || ACP_EXIT_EVENTS.has(event)) {
    handleAcpEnd(ctx, parsed.value, res);
    return;
  }
  sendError(res, 400, `Unknown ACP event: ${event}`, "invalid_event");
}
