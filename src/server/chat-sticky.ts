import type { PrintRunSuccess } from "../cli/agy-runner.js";
import type { EffortLevel } from "../core/openai-format.js";
import {
  computeConversationLookupKeys,
  computeFullPrefixHash,
  computeNextThreadKey,
  computePrefixRootHash,
  extractDeltaPrompt,
  type StickyMessage,
} from "../core/sticky.js";
import type { Account, Settings } from "../core/types.js";
import type { SessionBridge, StickyCacheEntry, StickyLock } from "./session-bridge.js";

export interface StickyDraftInput {
  readonly agyModel: string;
  readonly effort: EffortLevel | null;
  readonly messages?: readonly StickyMessage[];
  readonly explicitSessionKey?: string | null;
}

export interface StickyCandidate {
  readonly entry: StickyCacheEntry;
  readonly prompt: string;
  readonly keys: readonly string[];
}

export function resolveStickyCandidate(
  sessions: SessionBridge,
  settings: Settings,
  draft: StickyDraftInput,
  nowMs: number,
): StickyCandidate | null {
  if (!settings.stickyCacheEnabled || draft.messages === undefined || draft.messages.length === 0) {
    return null;
  }
  const keys = computeConversationLookupKeys(
    draft.agyModel,
    draft.effort,
    draft.messages,
    draft.explicitSessionKey ?? null,
  );
  if (keys.length === 0) {
    return null;
  }
  const entry = sessions.lookup(keys, nowMs, settings.stickyCacheTtlMin * 60_000);
  if (
    entry === null ||
    entry.accountId.length === 0 ||
    entry.conversationId.length === 0 ||
    entry.messageCount <= 0 ||
    entry.model !== draft.agyModel ||
    (entry.effort ?? null) !== (draft.effort ?? null)
  ) {
    return null;
  }
  if (draft.messages.length <= entry.messageCount) {
    return null;
  }
  if (sessions.isConversationInFlight(entry.conversationId)) {
    return null;
  }
  // Cross-thread isolation: a hit (especially via an explicit session header) is only valid
  // when the incoming history shares the exact opening context (system prompt + first user
  // turn). Otherwise treat it as a miss so a fresh conversation starts without leaking
  // Thread A or truncating Thread B.
  const incomingRootHash = computePrefixRootHash(draft.agyModel, draft.effort, draft.messages);
  if (incomingRootHash === null || entry.prefixRootHash.length === 0 || incomingRootHash !== entry.prefixRootHash) {
    return null;
  }
  // Full-prefix validation: every normalized message covered by the cached entry must match
  // byte-for-byte, even when lookup matched through an explicit session header. An edited
  // assistant reply or truncated history therefore falls back to a fresh conversation.
  if (entry.fullPrefixHash.length === 0) {
    return null;
  }
  const incomingPrefixHash = computeFullPrefixHash(
    draft.agyModel,
    draft.effort,
    draft.messages.slice(0, entry.messageCount),
  );
  if (incomingPrefixHash === null || incomingPrefixHash !== entry.fullPrefixHash) {
    return null;
  }
  const delta = extractDeltaPrompt(draft.messages, entry.messageCount);
  return delta.ok ? { entry, prompt: delta.value, keys } : null;
}

export function recordStickySuccess(
  sessions: SessionBridge,
  settings: Settings,
  draft: StickyDraftInput,
  account: Account,
  run: PrintRunSuccess,
  nowMs: number,
  lock: StickyLock | null = null,
): boolean {
  if (
    !settings.stickyCacheEnabled ||
    draft.messages === undefined ||
    draft.messages.length === 0 ||
    run.conversationId === null ||
    run.conversationId.length === 0 ||
    run.text.length === 0 ||
    run.divergentFinal
  ) {
    return false;
  }
  const prefixRootHash = computePrefixRootHash(draft.agyModel, draft.effort, draft.messages);
  if (prefixRootHash === null || prefixRootHash.length === 0) {
    return false;
  }
  const threadKey = computeNextThreadKey(draft.agyModel, draft.effort, draft.messages, run.text);
  const fullMessages: StickyMessage[] = [...draft.messages, { role: "assistant", content: run.text }];
  const fullPrefixHash = computeFullPrefixHash(draft.agyModel, draft.effort, fullMessages);
  if (fullPrefixHash === null || fullPrefixHash.length === 0) {
    return false;
  }
  const keys = draft.explicitSessionKey ? [threadKey, draft.explicitSessionKey] : [threadKey];
  const recordInput = {
    accountId: account.id,
    conversationId: run.conversationId,
    model: draft.agyModel,
    effort: draft.effort,
    messageCount: draft.messages.length + 1,
    prefixRootHash,
    fullPrefixHash,
    lastUsedAt: nowMs,
  };
  if (lock !== null) {
    return sessions.recordWithLock(lock, keys, recordInput, nowMs, settings.stickyCacheTtlMin * 60_000);
  }
  if (sessions.isConversationInFlight(run.conversationId)) {
    return false;
  }
  sessions.record(keys, recordInput, nowMs);
  return true;
}
