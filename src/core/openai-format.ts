import { redactAndTrim } from "./redact.js";
import type { ValidationResult } from "./settings.js";
import type { ResolvedBucket } from "./types.js";

const MALFORMED_PREVIEW_CHARACTERS = 160;
const MODEL_CREATED_UNIX_SECONDS = 1766620800;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
const EFFORT_SET: ReadonlySet<string> = new Set<string>(EFFORT_LEVELS);

export interface ModelCatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly bucket: ResolvedBucket;
}

export const MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  { id: "gemini-4-neon", label: "Gemini 4 Neon", bucket: "gemini" },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon", bucket: "gemini" },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", bucket: "gemini" },
  { id: "gemini-helium", label: "Gemini Helium", bucket: "gemini" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", bucket: "3p" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", bucket: "3p" },
];

export interface OpenAiModelObject {
  readonly id: string;
  readonly object: "model";
  readonly created: number;
  readonly owned_by: "agy-gateway";
  readonly agy_bucket: ResolvedBucket;
}

export function listOpenAiModels(): { readonly object: "list"; readonly data: readonly OpenAiModelObject[] } {
  return {
    object: "list",
    data: MODEL_CATALOG.map((entry) => ({
      id: entry.id,
      object: "model",
      created: MODEL_CREATED_UNIX_SECONDS,
      owned_by: "agy-gateway",
      agy_bucket: entry.bucket,
    })),
  };
}

export function validateModelName(value: unknown): ValidationResult<string> {
  if (typeof value !== "string") {
    return { ok: false, error: "model must be a string." };
  }
  const trimmed = value.trim();
  if (!MODEL_NAME_PATTERN.test(trimmed)) {
    return { ok: false, error: "model contains unsupported characters or is too long." };
  }
  return { ok: true, value: trimmed };
}

export function validateEffort(value: unknown): ValidationResult<EffortLevel | null> {
  if (value === undefined || value === null || value === "") {
    return { ok: true, value: null };
  }
  if (typeof value !== "string" || !EFFORT_SET.has(value.trim().toLowerCase())) {
    return { ok: false, error: `effort must be one of: ${EFFORT_LEVELS.join(", ")}.` };
  }
  return { ok: true, value: value.trim().toLowerCase() as EffortLevel };
}

/**
 * Split a catalog model suffix such as `gemini-4-neon-high` into base model + effort.
 * An explicit effort always wins over the suffix while the model stays normalized to its base id.
 */
export function resolveModelAndEffort(
  model: string,
  explicitEffort: EffortLevel | null,
): { readonly model: string; readonly effort: EffortLevel | null } {
  for (const entry of MODEL_CATALOG) {
    const prefix = `${entry.id}-`;
    if (!model.startsWith(prefix)) {
      continue;
    }
    const suffix = model.slice(prefix.length);
    if (EFFORT_SET.has(suffix)) {
      return { model: entry.id, effort: explicitEffort ?? (suffix as EffortLevel) };
    }
  }
  return { model, effort: explicitEffort };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function roleLabel(role: string): string {
  switch (role) {
    case "system":
    case "developer": {
      return "System";
    }
    case "user": {
      return "User";
    }
    case "assistant": {
      return "Assistant";
    }
    case "tool": {
      return "Tool";
    }
    case "function": {
      return "Function";
    }
    default: {
      return "Message";
    }
  }
}

function contentPartsToText(parts: readonly unknown[]): string {
  const fragments = parts
    .map((part) => {
      if (!isRecord(part)) {
        return "";
      }
      if (typeof part.text === "string" && (part.type === "text" || part.type === "input_text" || part.type === "output_text")) {
        return part.text;
      }
      if (part.type === "image_url" || part.type === "input_image") {
        return "[image omitted]";
      }
      return "";
    })
    .filter((fragment) => fragment.length > 0);
  return fragments.join("\n");
}

function messageContentToText(content: unknown): string | null {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return contentPartsToText(content);
  }
  if (content === null || content === undefined) {
    return "";
  }
  return null;
}

interface NormalizedMessage {
  readonly role: string;
  readonly content: string;
}

function normalizeMessage(raw: unknown): NormalizedMessage | string {
  if (!isRecord(raw)) {
    return "each message must be an object.";
  }
  if (typeof raw.role !== "string" || raw.role.trim().length === 0) {
    return "each message requires a role string.";
  }
  const content = messageContentToText(raw.content);
  if (content === null) {
    return "message content must be a string or an array of content parts.";
  }
  return { role: raw.role.trim().toLowerCase(), content };
}

/**
 * Deterministically convert OpenAI chat messages into a single agy print prompt.
 * A lone user message is passed through verbatim. Multi-turn chats use [Role] sections.
 */
export function openAiMessagesToPrompt(rawMessages: unknown): ValidationResult<string> {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return { ok: false, error: "messages must be a non-empty array." };
  }
  const normalized: NormalizedMessage[] = [];
  for (const raw of rawMessages) {
    const parsed = normalizeMessage(raw);
    if (typeof parsed === "string") {
      return { ok: false, error: parsed };
    }
    if (parsed.content.trim().length > 0) {
      normalized.push(parsed);
    }
  }
  if (normalized.length === 0) {
    return { ok: false, error: "messages must include at least one non-empty message." };
  }
  if (normalized.length === 1 && normalized[0].role === "user") {
    return { ok: true, value: normalized[0].content };
  }
  const prompt = normalized.map((message) => `[${roleLabel(message.role)}]\n${message.content}`).join("\n\n");
  return { ok: true, value: prompt };
}

export interface AgyUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
}

export const EMPTY_AGY_USAGE: AgyUsage = {
  inputTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  cacheReadTokens: 0,
  totalTokens: 0,
};

function numericField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.trunc(value);
}

export function extractAgyUsage(raw: unknown): AgyUsage | null {
  if (!isRecord(raw)) {
    return null;
  }
  const inputTokens = numericField(raw, "input_tokens");
  const outputTokens = numericField(raw, "output_tokens");
  const thinkingTokens = numericField(raw, "thinking_tokens");
  const cacheReadTokens = numericField(raw, "cache_read_tokens");
  const fallbackTotal = inputTokens + outputTokens + thinkingTokens;
  const totalTokens = numericField(raw, "total_tokens") || fallbackTotal;
  return { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, totalTokens };
}

export type AgyStreamSignal =
  | { readonly kind: "init" }
  | { readonly kind: "delta"; readonly text: string }
  | { readonly kind: "result"; readonly status: string; readonly response: string; readonly usage: AgyUsage }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "malformed"; readonly lineNumber: number; readonly preview: string }
  | { readonly kind: "ignored" };

export interface AgyStreamConsumeResult {
  readonly state: AgyStreamState;
  readonly signals: readonly AgyStreamSignal[];
  readonly progress: boolean;
}

export interface AgyStreamState {
  readonly text: string;
  readonly usage: AgyUsage;
  readonly resultStatus: string | null;
  readonly resultResponse: string | null;
  readonly resultError: string | null;
  readonly hasResult: boolean;
  readonly divergentFinal: boolean;
  readonly errorMessage: string | null;
  readonly rawErrorMessage: string | null;
  readonly lineNumber: number;
  readonly malformedCount: number;
  readonly sawInit: boolean;
  readonly conversationId: string | null;
}

export const INITIAL_AGY_STREAM_STATE: AgyStreamState = {
  text: "",
  usage: EMPTY_AGY_USAGE,
  resultStatus: null,
  resultResponse: null,
  resultError: null,
  hasResult: false,
  divergentFinal: false,
  errorMessage: null,
  rawErrorMessage: null,
  lineNumber: 0,
  malformedCount: 0,
  sawInit: false,
  conversationId: null,
};

function malformedStep(state: AgyStreamState, line: string): { state: AgyStreamState; signal: AgyStreamSignal } {
  const lineNumber = state.lineNumber + 1;
  const preview = redactAndTrim(line, MALFORMED_PREVIEW_CHARACTERS);
  return {
    state: { ...state, lineNumber, malformedCount: state.malformedCount + 1 },
    signal: { kind: "malformed", lineNumber, preview },
  };
}

function errorEventText(record: Record<string, unknown>): string {
  const nested = isRecord(record.error) ? record.error : record;
  const candidate = nested.message ?? record.message ?? (typeof record.error === "string" ? record.error : null);
  return typeof candidate === "string" && candidate.trim().length > 0 ? candidate : "agy reported an error event";
}

function safeSerializeErrorValue(value: unknown, fallback: string): string {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" && serialized.length > 0 ? serialized : fallback;
  } catch {
    return fallback;
  }
}

/** Extract result.error without silently dropping malformed non-null/non-undefined error values. */
function resultErrorText(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : null;
  }
  if (!isRecord(value)) {
    return safeSerializeErrorValue(value, "malformed result error value");
  }
  const code = typeof value.code === "string" || typeof value.code === "number" ? String(value.code).trim() : "";
  const message = typeof value.message === "string" ? value.message.trim() : "";
  const parts = [code, message].filter((part) => part.length > 0);
  if (parts.length > 0) {
    return parts.join(": ");
  }
  return safeSerializeErrorValue(value, "malformed result error object");
}

function conversationIdField(record: Record<string, unknown>, fallback: string | null): string | null {
  const value = record.conversation_id;
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function handleResultEvent(
  state: AgyStreamState,
  payload: Record<string, unknown>,
  rawLine: string,
): AgyStreamConsumeResult {
  const resultRecord = payload.result;
  if (!isRecord(resultRecord)) {
    const malformed = malformedStep(state, rawLine);
    return { state: malformed.state, signals: [malformed.signal], progress: false };
  }
  const status = typeof resultRecord.status === "string" ? resultRecord.status.trim() : "";
  const responseValid =
    resultRecord.response === undefined || resultRecord.response === null || typeof resultRecord.response === "string";
  const response = typeof resultRecord.response === "string" ? resultRecord.response : "";
  const resultError = resultErrorText(resultRecord.error);
  const lineNumber = state.lineNumber + 1;
  const usage = extractAgyUsage(resultRecord.usage) ?? state.usage;
  const conversationId = conversationIdField(payload, conversationIdField(resultRecord, state.conversationId));
  const malformedCount = status.length === 0 || !responseValid ? state.malformedCount + 1 : state.malformedCount;

  // Preserve explicit auth/ToS/result errors even when status or response shape is malformed.
  if (state.errorMessage !== null) {
    const extraError = resultError ?? (status !== "SUCCESS" && response.length > 0 ? response : "");
    const combinedRaw = [state.rawErrorMessage ?? "", extraError].filter((part) => part.length > 0).join("\n");
    return {
      state: {
        ...state,
        lineNumber,
        malformedCount,
        hasResult: true,
        resultStatus: status.length > 0 ? status : state.resultStatus,
        resultResponse: response,
        resultError: resultError ?? state.resultError,
        usage,
        rawErrorMessage: combinedRaw.length > 0 ? combinedRaw : state.rawErrorMessage,
        conversationId,
      },
      signals: [{ kind: "ignored" }],
      progress: false,
    };
  }
  if (resultError !== null) {
    const message = redactAndTrim(resultError, 400);
    return {
      state: {
        ...state,
        lineNumber,
        malformedCount,
        hasResult: true,
        resultStatus: status.length > 0 ? status : "ERROR",
        resultResponse: response,
        resultError,
        usage,
        errorMessage: message,
        rawErrorMessage: resultError,
        conversationId,
      },
      signals: [{ kind: "error", message }],
      progress: false,
    };
  }
  if (status.length === 0 || !responseValid) {
    const malformed = malformedStep(state, rawLine);
    return { state: malformed.state, signals: [malformed.signal], progress: false };
  }
  if (status !== "SUCCESS") {
    const rawMessage = response.length > 0 ? response : `agy result status ${status}`;
    const message = redactAndTrim(rawMessage, 400);
    return {
      state: {
        ...state,
        lineNumber,
        hasResult: true,
        resultStatus: status,
        resultResponse: response,
        resultError: null,
        usage,
        errorMessage: message,
        rawErrorMessage: rawMessage,
        conversationId,
      },
      signals: [{ kind: "error", message }],
      progress: false,
    };
  }
  const streamedBefore = state.text;
  const signals: AgyStreamSignal[] = [];
  let text = state.text;
  if (response.length > 0) {
    if (text.length === 0) {
      text = response;
      signals.push({ kind: "delta", text: response });
    } else if (response !== text && response.startsWith(text)) {
      const remainder = response.slice(text.length);
      text = response;
      if (remainder.length > 0) {
        signals.push({ kind: "delta", text: remainder });
      }
    }
  }
  const divergentFinal = response.length > 0 && streamedBefore.trim().length > 0 && text.trim() !== response.trim();
  const nextState: AgyStreamState = {
    ...state,
    lineNumber,
    text,
    usage,
    hasResult: true,
    resultStatus: status,
    resultResponse: response,
    resultError: null,
    divergentFinal,
    conversationId,
  };
  signals.push({ kind: "result", status, response: text, usage });
  return { state: nextState, signals, progress: true };
}

/**
 * Pure reducer for one NDJSON line from `agy --output-format stream-json`.
 * Malformed lines are quarantined with a redacted preview and never abort the stream.
 * Late events after a terminal result or error are ignored and never reset the watchdog.
 */
export function consumeAgyStreamLine(state: AgyStreamState, rawLine: string): AgyStreamConsumeResult {
  const line = rawLine.trim();
  if (line.length === 0) {
    return { state, signals: [{ kind: "ignored" }], progress: false };
  }
  const parsed = tryParseJson(line);
  if (!parsed.ok || !isRecord(parsed.value)) {
    const malformed = malformedStep(state, line);
    return { state: malformed.state, signals: [malformed.signal], progress: false };
  }
  const payload = parsed.value;
  const eventName = typeof payload.event === "string" ? payload.event : "";
  const lineNumber = state.lineNumber + 1;
  if (state.hasResult) {
    return { state: { ...state, lineNumber }, signals: [{ kind: "ignored" }], progress: false };
  }
  if (state.errorMessage !== null && eventName !== "result") {
    return { state: { ...state, lineNumber }, signals: [{ kind: "ignored" }], progress: false };
  }
  switch (eventName) {
    case "init": {
      const firstInit = !state.sawInit;
      return {
        state: {
          ...state,
          lineNumber,
          sawInit: true,
          conversationId: firstInit ? conversationIdField(payload, state.conversationId) : state.conversationId,
        },
        signals: [{ kind: "init" }],
        progress: firstInit,
      };
    }
    case "step_update": {
      return consumeStepUpdate(state, payload, line);
    }
    case "result": {
      return handleResultEvent(state, payload, line);
    }
    case "error": {
      const rawMessage = errorEventText(payload);
      const message = redactAndTrim(rawMessage, 400);
      return {
        state: { ...state, lineNumber, errorMessage: message, rawErrorMessage: rawMessage },
        signals: [{ kind: "error", message }],
        progress: false,
      };
    }
    default: {
      return { state: { ...state, lineNumber }, signals: [{ kind: "ignored" }], progress: false };
    }
  }
}

function consumeStepUpdate(
  state: AgyStreamState,
  payload: Record<string, unknown>,
  rawLine: string,
): AgyStreamConsumeResult {
  const update = payload.step_update;
  if (!isRecord(update)) {
    const malformed = malformedStep(state, rawLine);
    return { state: malformed.state, signals: [malformed.signal], progress: false };
  }
  const lineNumber = state.lineNumber + 1;
  const usage = extractAgyUsage(update.usage) ?? state.usage;
  const stepType = typeof update.step_type === "string" ? update.step_type : "";
  const textDelta = typeof update.text_delta === "string" ? update.text_delta : "";
  if (stepType !== "agent_response" || textDelta.length === 0) {
    return { state: { ...state, lineNumber, usage }, signals: [{ kind: "ignored" }], progress: false };
  }
  return {
    state: { ...state, lineNumber, usage, text: state.text + textDelta },
    signals: [{ kind: "delta", text: textDelta }],
    progress: true,
  };
}

function tryParseJson(line: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(line) as unknown };
  } catch {
    return { ok: false };
  }
}

export function findModelLabel(model: string): string | null {
  return MODEL_CATALOG.find((entry) => entry.id === model)?.label ?? null;
}

export {
  SSE_DONE,
  buildCompletionResponse,
  buildDeltaSse,
  buildErrorSse,
  buildFinishSse,
  buildRoleSse,
  toOpenAiUsage,
} from "./openai-sse.js";
export type { OpenAiUsage } from "./openai-sse.js";
