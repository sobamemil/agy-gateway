import type { IncomingMessage, ServerResponse } from "node:http";
import {
  SSE_DONE,
  buildCompletionResponse,
  buildDeltaSse,
  buildErrorSse,
  buildFinishSse,
  buildRoleSse,
  listOpenAiModels,
  openAiMessagesToPrompt,
  resolveModelAndEffort,
  validateEffort,
  validateModelName,
  type AgyUsage,
} from "../core/openai-format.js";
import { classifyModelBucket } from "../core/quota.js";
import { redactAndTrim, redactedErrorMessage } from "../core/redact.js";
import { normalizeExplicitSessionKey, normalizeStickyMessages, type StickyMessage } from "../core/sticky.js";
import type { AttemptError } from "../core/types.js";
import { runWithFailover, type ChatDraft, type ChatExecution } from "./chat-executor.js";
import type { GatewayContext } from "./context.js";
import {
  MAX_CHAT_BODY_BYTES,
  isRecord,
  newIdentifier,
  readJsonBody,
  safeWrite,
  sendJson,
  sendMethodNotAllowed,
  sendSseHeaders,
} from "./http-util.js";

const LIST_MODELS_METHODS = ["GET"] as const;
const CHAT_METHODS = ["POST"] as const;

type MutableChatDraft = Omit<ChatDraft, "signal">;

interface ChatLogFields {
  readonly status: "success" | "error" | "cancelled";
  readonly httpStatus: number | null;
  readonly accountId: string | null;
  readonly accountAlias: string | null;
  readonly attemptsStarted: number;
  readonly attemptErrors: readonly AttemptError[];
  readonly usage: AgyUsage;
  readonly error: string | null;
  readonly cacheReused?: boolean;
}

function sendOpenAiError(
  res: ServerResponse,
  status: number,
  message: string,
  type: string,
  code: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  sendJson(
    res,
    status,
    { error: { message: redactAndTrim(message, 500), type, param: null, code } },
    extraHeaders,
  );
}

function badRequest(res: ServerResponse, status: number, message: string): void {
  sendOpenAiError(res, status, message, "invalid_request_error", "invalid_request");
}

function firstHeaderValue(value: string | readonly string[] | undefined): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === "string") {
    return value[0];
  }
  return null;
}

function explicitSessionKeyFor(headers: IncomingMessage["headers"]): string | null {
  // Only explicit conversation headers pin a session. OpenAI's end-user `body.user` identifies
  // a caller, not a conversation, so it must never bridge separate threads.
  const raw = firstHeaderValue(headers["x-session-id"]) ?? firstHeaderValue(headers["prompt_cache_key"]);
  return normalizeExplicitSessionKey(raw);
}

function parseChatDraftResult(
  parsed:
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly status: number; readonly error: string },
  clock: () => number,
  headers: IncomingMessage["headers"],
): { readonly ok: true; readonly draft: MutableChatDraft } | { readonly ok: false; readonly status: number; readonly error: string } {
  if (!parsed.ok) {
    return { ok: false, status: parsed.status, error: parsed.error };
  }
  if (!isRecord(parsed.value)) {
    return { ok: false, status: 400, error: "Request body must be a JSON object." };
  }
  const body = parsed.value;
  const model = validateModelName(body.model);
  if (!model.ok) {
    return { ok: false, status: 400, error: model.error };
  }
  const prompt = openAiMessagesToPrompt(body.messages);
  if (!prompt.ok) {
    return { ok: false, status: 400, error: prompt.error };
  }
  const effort = validateEffort(body.reasoning_effort ?? body.reasoningEffort ?? body.effort);
  if (!effort.ok) {
    return { ok: false, status: 400, error: effort.error };
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return { ok: false, status: 400, error: "stream must be a boolean." };
  }
  const resolved = resolveModelAndEffort(model.value, effort.value);
  const nowMs = clock();
  const normalized = normalizeStickyMessages(body.messages);
  const messages: readonly StickyMessage[] = normalized.ok ? normalized.messages : [];
  return {
    ok: true,
    draft: {
      requestId: newIdentifier("chatcmpl"),
      created: Math.floor(nowMs / 1000),
      startedAtMs: nowMs,
      requestedModel: model.value,
      agyModel: resolved.model,
      effort: resolved.effort,
      prompt: prompt.value,
      stream: body.stream === true,
      bucket: classifyModelBucket(resolved.model),
      messages,
      explicitSessionKey: explicitSessionKeyFor(headers),
    },
  };
}

function emptyUsage(): AgyUsage {
  return { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
}

function recordChatLog(ctx: GatewayContext, draft: ChatDraft, fields: ChatLogFields): void {
  try {
    ctx.store.addRequestLog({
      requestId: draft.requestId,
      timestamp: new Date(draft.startedAtMs).toISOString(),
      interface: "openai",
      model: draft.requestedModel,
      bucket: draft.bucket,
      accountId: fields.accountId,
      accountAlias: fields.accountAlias,
      status: fields.status,
      httpStatus: fields.httpStatus,
      latencyMs: Math.max(0, ctx.clock() - draft.startedAtMs),
      promptTokens: fields.usage.inputTokens,
      completionTokens: fields.usage.outputTokens,
      totalTokens: fields.usage.totalTokens,
      cacheReadTokens: fields.usage.cacheReadTokens,
      cacheReused: fields.cacheReused === true,
      failoverAttempts: Math.max(0, fields.attemptsStarted - 1),
      attemptErrors: fields.attemptErrors,
      error: fields.error,
    });
  } catch (error) {
    console.error("[agy-gateway] failed to persist request log:", redactedErrorMessage(error, 200));
  }
}

function logFromExecution(
  ctx: GatewayContext,
  draft: ChatDraft,
  execution: ChatExecution,
  httpStatusOverride: number | null = null,
): void {
  if (execution.status === "success") {
    recordChatLog(ctx, draft, {
      status: "success",
      httpStatus: 200,
      accountId: execution.account.id,
      accountAlias: execution.account.alias,
      attemptsStarted: execution.attemptsStarted,
      attemptErrors: execution.attemptErrors,
      usage: execution.state.usage,
      error: null,
      cacheReused: execution.cacheReused,
    });
    return;
  }
  if (execution.status === "cancelled") {
    recordChatLog(ctx, draft, {
      status: "cancelled",
      httpStatus: httpStatusOverride,
      accountId: execution.accountId,
      accountAlias: execution.accountAlias,
      attemptsStarted: execution.attemptsStarted,
      attemptErrors: execution.attemptErrors,
      usage: emptyUsage(),
      error: "Request cancelled by client.",
    });
    return;
  }
  recordChatLog(ctx, draft, {
    status: "error",
    httpStatus: httpStatusOverride ?? execution.httpStatus,
    accountId: execution.accountId,
    accountAlias: execution.accountAlias,
    attemptsStarted: execution.attemptsStarted,
    attemptErrors: execution.attemptErrors,
    usage: emptyUsage(),
    error: execution.message,
  });
}

async function handleStreamingChat(ctx: GatewayContext, draft: ChatDraft, res: ServerResponse): Promise<void> {
  let headersFlushed = false;
  const onDelta = (text: string): void => {
    if (!headersFlushed) {
      sendSseHeaders(res, { "x-request-id": draft.requestId });
      safeWrite(res, buildRoleSse(draft.requestId, draft.created, draft.requestedModel));
      headersFlushed = true;
    }
    safeWrite(res, buildDeltaSse(draft.requestId, draft.created, draft.requestedModel, text));
  };
  const execution = await runWithFailover(ctx, draft, onDelta);
  if (execution.status === "success") {
    if (!headersFlushed) {
      sendSseHeaders(res, { "x-request-id": draft.requestId });
      safeWrite(res, buildRoleSse(draft.requestId, draft.created, draft.requestedModel));
      if (execution.state.text.length > 0) {
        safeWrite(res, buildDeltaSse(draft.requestId, draft.created, draft.requestedModel, execution.state.text));
      }
    }
    safeWrite(res, buildFinishSse(draft.requestId, draft.created, draft.requestedModel, "stop", execution.state.usage));
    safeWrite(res, SSE_DONE);
    if (!res.writableEnded) {
      res.end();
    }
    logFromExecution(ctx, draft, execution);
    return;
  }
  if (execution.status === "cancelled") {
    if (!res.writableEnded && !res.destroyed) {
      if (headersFlushed) {
        res.end();
      } else {
        sendOpenAiError(res, 499, "Request cancelled by client.", "api_error", "cancelled", { "x-request-id": draft.requestId });
      }
    }
    logFromExecution(ctx, draft, execution, headersFlushed ? 200 : null);
    return;
  }
  if (headersFlushed) {
    safeWrite(res, buildErrorSse(execution.message, execution.code));
    safeWrite(res, SSE_DONE);
    if (!res.writableEnded) {
      res.end();
    }
    logFromExecution(ctx, draft, execution, 200);
    return;
  }
  sendOpenAiError(res, execution.httpStatus, execution.message, execution.errorType, execution.code, {
    "x-request-id": draft.requestId,
  });
  logFromExecution(ctx, draft, execution);
}

async function handleNonStreamingChat(ctx: GatewayContext, draft: ChatDraft, res: ServerResponse): Promise<void> {
  const execution = await runWithFailover(ctx, draft, undefined);
  if (execution.status === "success") {
    const body = buildCompletionResponse({
      id: draft.requestId,
      created: draft.created,
      model: draft.requestedModel,
      state: execution.state,
    });
    sendJson(res, 200, body, { "x-request-id": draft.requestId });
    logFromExecution(ctx, draft, execution);
    return;
  }
  if (execution.status === "cancelled") {
    if (!res.destroyed) {
      sendOpenAiError(res, 499, "Request cancelled by client.", "api_error", "cancelled", { "x-request-id": draft.requestId });
    }
    logFromExecution(ctx, draft, execution, res.destroyed ? null : 499);
    return;
  }
  sendOpenAiError(res, execution.httpStatus, execution.message, execution.errorType, execution.code, {
    "x-request-id": draft.requestId,
  });
  logFromExecution(ctx, draft, execution);
}

async function handleChatCompletions(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, CHAT_METHODS);
    return;
  }
  const controller = new AbortController();
  const abort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  const onReqAborted = (): void => abort();
  const onReqClose = (): void => {
    if (!req.complete) {
      abort();
    }
  };
  const onResClose = (): void => {
    if (!res.writableEnded) {
      abort();
    }
  };
  req.on("aborted", onReqAborted);
  req.on("close", onReqClose);
  res.on("close", onResClose);
  try {
    if (req.aborted || res.closed || res.destroyed) {
      abort();
      return;
    }
    const body = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
    if (req.aborted || res.closed || res.destroyed || controller.signal.aborted) {
      abort();
      return;
    }
    const parsed = parseChatDraftResult(body, ctx.clock, req.headers);
    if (!parsed.ok) {
      badRequest(res, parsed.status, parsed.error);
      return;
    }
    const draft: ChatDraft = { ...parsed.draft, signal: controller.signal };
    if (draft.stream) {
      await handleStreamingChat(ctx, draft, res);
    } else {
      await handleNonStreamingChat(ctx, draft, res);
    }
  } finally {
    req.off("aborted", onReqAborted);
    req.off("close", onReqClose);
    res.off("close", onResClose);
  }
}

function handleModels(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, LIST_MODELS_METHODS);
    return;
  }
  sendJson(res, 200, listOpenAiModels());
}

/** Route OpenAI-compatible endpoints. Returns true when the request was handled. */
export async function handleOpenAiRequest(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  if (url.pathname === "/v1/models") {
    handleModels(req, res);
    return true;
  }
  if (url.pathname === "/v1/chat/completions") {
    await handleChatCompletions(ctx, req, res);
    return true;
  }
  if (url.pathname.startsWith("/v1/")) {
    sendOpenAiError(res, 404, "Unknown OpenAI-compatible endpoint.", "invalid_request_error", "not_found");
    return true;
  }
  return false;
}
