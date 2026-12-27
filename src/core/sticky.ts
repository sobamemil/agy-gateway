import { createHash } from "node:crypto";
import type { ValidationResult } from "./settings.js";

const MAX_EXPLICIT_KEY_CHARACTERS = 256;
const ASSISTANT_ROLE = "assistant";

export interface StickyMessage {
  readonly role: string;
  readonly content: string;
}

export type StickyMessagesResult =
  | { readonly ok: true; readonly messages: readonly StickyMessage[] }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentPartsToText(parts: readonly unknown[]): string {
  return parts
    .map((part) => {
      if (!isRecord(part)) {
        return "";
      }
      if (
        typeof part.text === "string" &&
        (part.type === "text" || part.type === "input_text" || part.type === "output_text")
      ) {
        return part.text;
      }
      if (part.type === "image_url" || part.type === "input_image") {
        return "[image omitted]";
      }
      return "";
    })
    .filter((fragment) => fragment.length > 0)
    .join("\n");
}

function contentToText(content: unknown): string | null {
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

/** Normalize OpenAI messages into trimmed role + text pairs, dropping empty-content entries. */
export function normalizeStickyMessages(rawMessages: unknown): StickyMessagesResult {
  if (!Array.isArray(rawMessages)) {
    return { ok: false, error: "messages must be an array." };
  }
  const messages: StickyMessage[] = [];
  for (const raw of rawMessages) {
    if (!isRecord(raw)) {
      return { ok: false, error: "each message must be an object." };
    }
    if (typeof raw.role !== "string" || raw.role.trim().length === 0) {
      return { ok: false, error: "each message requires a role string." };
    }
    const content = contentToText(raw.content);
    if (content === null) {
      return { ok: false, error: "message content must be a string or an array of content parts." };
    }
    if (content.trim().length === 0) {
      continue;
    }
    messages.push({ role: raw.role.trim().toLowerCase(), content });
  }
  return { ok: true, messages };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function threadHash(model: string, effort: string | null | undefined, messages: readonly StickyMessage[]): string {
  const canonical = JSON.stringify([model, effort ?? "", messages.map((message) => [message.role, message.content])]);
  return sha256Hex(canonical);
}

function trailingUserRunStart(messages: readonly StickyMessage[]): number {
  let start = messages.length;
  while (start > 0 && messages[start - 1].role === "user") {
    start -= 1;
  }
  return start;
}

/** Hash an explicit session key (x-session-id / prompt_cache_key) into a bounded key. */
export function normalizeExplicitSessionKey(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return sha256Hex(`explicit:${[...trimmed].slice(0, MAX_EXPLICIT_KEY_CHARACTERS).join("")}`);
}

/**
 * Deterministic lookup keys for a multi-turn conversation.
 * The prefix hash covers everything prior to the trailing new user message(s) and matches the
 * thread key recorded after the previous assistant reply.
 */
export function computeConversationLookupKeys(
  model: string,
  effort: string | null | undefined,
  rawMessages: unknown,
  explicitSessionKey: string | null = null,
): string[] {
  const normalized = normalizeStickyMessages(rawMessages);
  if (!normalized.ok) {
    return explicitSessionKey === null ? [] : [explicitSessionKey];
  }
  const messages = normalized.messages;
  const keys: string[] = [];
  const prefixStart = trailingUserRunStart(messages);
  if (messages.length >= 2 && prefixStart > 0) {
    keys.push(threadHash(model, effort, messages.slice(0, prefixStart)));
  }
  if (explicitSessionKey !== null && explicitSessionKey.length > 0) {
    keys.push(explicitSessionKey);
  }
  return keys;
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

function formatStickyPrompt(messages: readonly StickyMessage[]): string {
  if (messages.length === 1 && messages[0].role === "user") {
    return messages[0].content;
  }
  return messages.map((message) => `[${roleLabel(message.role)}]\n${message.content}`).join("\n\n");
}

/** Return only the newly appended trailing messages after `matchedMessageCount` normalized messages. */
export function extractDeltaMessages(rawMessages: unknown, matchedMessageCount: number): StickyMessage[] {
  const normalized = normalizeStickyMessages(rawMessages);
  if (!normalized.ok) {
    return [];
  }
  const start = Number.isFinite(matchedMessageCount) ? Math.max(0, Math.floor(matchedMessageCount)) : 0;
  return normalized.messages.slice(start);
}

/** Format the trailing delta as a clean agy --conversation prompt (never full history). */
export function extractDeltaPrompt(rawMessages: unknown, matchedMessageCount: number): ValidationResult<string> {
  const delta = extractDeltaMessages(rawMessages, matchedMessageCount);
  if (delta.length === 0) {
    return { ok: false, error: "No new messages after the matched conversation prefix." };
  }
  return { ok: true, value: formatStickyPrompt(delta) };
}

/** Hash of the full thread including the assistant reply, so the client's next turn hits immediately. */
export function computeNextThreadKey(
  model: string,
  effort: string | null | undefined,
  rawMessages: unknown,
  assistantReply: string,
): string {
  const normalized = normalizeStickyMessages(rawMessages);
  const messages = normalized.ok ? normalized.messages : [];
  const full = [...messages, { role: ASSISTANT_ROLE, content: assistantReply }];
  return threadHash(model, effort, full);
}

/** Hash of the full normalized prefix that a sticky entry claims to cover. */
export function computeFullPrefixHash(
  model: string,
  effort: string | null | undefined,
  rawMessages: unknown,
): string | null {
  const normalized = normalizeStickyMessages(rawMessages);
  if (!normalized.ok) {
    return null;
  }
  return threadHash(model, effort, normalized.messages);
}

/** Hash of the opening context (leading system prompt + first user turn) used to detect cross-thread reuse. */
export function computePrefixRootHash(
  model: string,
  effort: string | null | undefined,
  rawMessages: unknown,
): string | null {
  const normalized = normalizeStickyMessages(rawMessages);
  if (!normalized.ok || normalized.messages.length === 0) {
    return null;
  }
  const messages = normalized.messages;
  const firstUserIndex = messages.findIndex((message) => message.role === "user");
  const root = firstUserIndex >= 0 ? messages.slice(0, firstUserIndex + 1) : messages;
  return threadHash(model, effort, root);
}
