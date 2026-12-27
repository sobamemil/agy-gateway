import type { PrintRunResult, PrintRunSuccess } from "../cli/agy-runner.js";
import type { EffortLevel } from "../core/openai-format.js";
import { failoverEligibleForKind } from "../core/quota.js";
import { redactAndTrim } from "../core/redact.js";
import { selectAccount } from "../core/router.js";
import type { StickyMessage } from "../core/sticky.js";
import {
  MAX_FAILOVER_HOPS,
  type Account,
  type AttemptError,
  type ResolvedBucket,
  type SelectionResult,
  type Settings,
} from "../core/types.js";
import {
  applyAttemptFailure,
  cancelledExecution,
  failedExecution,
  selectionFailureExecution,
  streamStateFromRun,
  type ChatExecution,
  type LastFailure,
} from "./chat-outcomes.js";
import { recordStickySuccess, resolveStickyCandidate, type StickyCandidate } from "./chat-sticky.js";
import type { GatewayContext } from "./context.js";
import type { StickyLock } from "./session-bridge.js";

export type {
  CancelledExecution,
  ChatExecution,
  FailedExecution,
  SuccessExecution,
} from "./chat-outcomes.js";

export interface ChatDraft {
  readonly requestId: string;
  readonly created: number;
  readonly startedAtMs: number;
  readonly requestedModel: string;
  readonly agyModel: string;
  readonly effort: EffortLevel | null;
  readonly prompt: string;
  readonly stream: boolean;
  readonly bucket: ResolvedBucket;
  readonly signal: AbortSignal;
  readonly messages?: readonly StickyMessage[];
  readonly explicitSessionKey?: string | null;
}

interface LoopState {
  excluded: Set<string>;
  attemptErrors: AttemptError[];
  attemptsStarted: number;
  leaseIndex: number;
  lastFailure: LastFailure | null;
  stickyHit: StickyCandidate | null;
  stickyResolved: boolean;
  stickyRetried: boolean;
  warmFallback: boolean;
}

interface PreparedAttempt {
  readonly account: Account;
  readonly leaseKey: string;
  readonly stickyLock: StickyLock | null;
  readonly prompt: string;
  readonly conversationId: string | null;
  readonly useSticky: boolean;
  readonly useServer: boolean;
}

interface ReservedAttempt {
  readonly leaseKey: string;
  readonly stickyLock: StickyLock | null;
  readonly useSticky: boolean;
  readonly useServer: boolean;
}

function selectCurrentAccount(
  ctx: GatewayContext,
  draft: ChatDraft,
  settings: Settings,
  excluded: ReadonlySet<string>,
  nowMs: number,
  preferredAccountId: string | null,
): SelectionResult {
  return selectAccount({
    accounts: ctx.store.listAccounts(),
    activeConcurrency: ctx.tracker.snapshot(nowMs),
    bucket: draft.bucket,
    policy: settings.strategy,
    reservePct: settings.reservePct,
    maxConcurrentPerAccount: settings.maxConcurrentPerAccount,
    nowMs,
    excludeAccountIds: excluded,
    preferredAccountId,
    preferEarlierReset: settings.preferEarlierReset,
  });
}

async function reserveAttemptResources(
  ctx: GatewayContext,
  draft: ChatDraft,
  settings: Settings,
  state: LoopState,
  account: Account,
  nowMs: number,
): Promise<ReservedAttempt> {
  const leaseKey = `http:${draft.requestId}:${state.leaseIndex}`;
  state.leaseIndex += 1;
  state.attemptsStarted += 1;
  // Reserve capacity synchronously before any await so parallel requests cannot oversubscribe.
  ctx.tracker.begin(leaseKey, account.id, nowMs);
  const sticky = state.stickyHit;
  let useSticky =
    !state.stickyRetried &&
    sticky !== null &&
    sticky.entry.accountId === account.id &&
    sticky.entry.messageCount < (draft.messages?.length ?? 0);
  let stickyLock: StickyLock | null = null;
  if (useSticky && sticky !== null) {
    stickyLock = ctx.sessions.tryAcquireSticky(
      sticky.keys,
      sticky.entry,
      nowMs,
      settings.stickyCacheTtlMin * 60_000,
    );
    if (stickyLock === null) {
      useSticky = false;
      state.stickyHit = null;
    }
  }
  let useServer = false;
  try {
    useServer =
      settings.warmServerEnabled &&
      account.mode === "isolated" &&
      !state.warmFallback &&
      (await ctx.warm.ensureWarm(account));
  } catch (error) {
    ctx.tracker.end(leaseKey);
    if (stickyLock !== null) {
      ctx.sessions.releaseConversation(stickyLock.conversationId);
    }
    throw error;
  }
  return { leaseKey, stickyLock, useSticky, useServer };
}

async function prepareAttempt(
  ctx: GatewayContext,
  draft: ChatDraft,
  settings: Settings,
  state: LoopState,
  nowMs: number,
): Promise<{ readonly ok: true; readonly attempt: PreparedAttempt } | { readonly ok: false; readonly result: ChatExecution }> {
  if (!state.stickyResolved && !state.stickyRetried) {
    state.stickyResolved = true;
    state.stickyHit = resolveStickyCandidate(ctx.sessions, settings, draft, nowMs);
  }
  const preferredAccountId = state.stickyHit?.entry.accountId ?? null;
  const selection = selectCurrentAccount(ctx, draft, settings, state.excluded, nowMs, preferredAccountId);
  if (!selection.ok) {
    if (state.lastFailure === null) {
      return { ok: false, result: selectionFailureExecution(selection, state.attemptErrors) };
    }
    const message = `${selection.detail} Last error: ${state.lastFailure.message}`;
    return {
      ok: false,
      result: failedExecution({ ...state.lastFailure, message }, state.attemptsStarted, state.attemptErrors),
    };
  }
  const account = selection.account;
  const reserved = await reserveAttemptResources(ctx, draft, settings, state, account, nowMs);
  const sticky = state.stickyHit;
  return {
    ok: true,
    attempt: {
      account,
      leaseKey: reserved.leaseKey,
      stickyLock: reserved.stickyLock,
      prompt: reserved.useSticky && sticky !== null ? sticky.prompt : draft.prompt,
      conversationId: reserved.useSticky && sticky !== null ? sticky.entry.conversationId : null,
      useSticky: reserved.useSticky,
      useServer: reserved.useServer,
    },
  };
}

function isWarmFallbackEligible(
  run: Extract<PrintRunResult, { ok: false }>,
  state: LoopState,
  useServer: boolean,
): boolean {
  return (
    useServer &&
    !state.warmFallback &&
    (run.kind === "transient" || run.kind === "unknown") &&
    !run.emittedText &&
    run.uncertainProgress !== true &&
    run.code !== "stream_idle_timeout" &&
    run.code !== "incomplete_stream"
  );
}

function handlePreOutputFailure(
  ctx: GatewayContext,
  account: Account,
  run: Extract<PrintRunResult, { ok: false }>,
  state: LoopState,
  attempt: PreparedAttempt,
): "retry" | "bookkeep" {
  const { useSticky, useServer, stickyLock } = attempt;
  const warmColdEligible = isWarmFallbackEligible(run, state, useServer);
  const uncertain = run.emittedText || run.uncertainProgress === true || run.code === "incomplete_stream";
  if (useSticky && stickyLock !== null && uncertain) {
    ctx.sessions.invalidateConversation(stickyLock.conversationId);
    state.stickyHit = null;
    return "bookkeep";
  }
  if (run.emittedText) {
    return "bookkeep";
  }
  // Only a sticky attempt with an unknown error may invalidate the cached conversation and
  // retry with the fresh full prompt. Policy/auth/rate-limit failures must never duplicate a
  // request or mutate another account's healthy sticky entry.
  if (useSticky && state.stickyHit !== null && !state.stickyRetried && run.kind === "unknown") {
    ctx.sessions.invalidateConversation(stickyLock?.conversationId ?? state.stickyHit.entry.conversationId);
    state.stickyHit = null;
    state.stickyRetried = true;
    if (warmColdEligible) {
      ctx.warm.markCold(account.id);
      state.warmFallback = true;
    }
    state.attemptsStarted -= 1;
    return "retry";
  }
  if (warmColdEligible) {
    ctx.warm.markCold(account.id);
    state.warmFallback = true;
    state.attemptsStarted -= 1;
    return "retry";
  }
  return "bookkeep";
}

function releaseAttemptResources(ctx: GatewayContext, attempt: PreparedAttempt): void {
  ctx.tracker.end(attempt.leaseKey);
  if (attempt.useServer) {
    ctx.warm.release(attempt.account.id);
  }
}

function releaseStickyLock(ctx: GatewayContext, attempt: PreparedAttempt): void {
  if (attempt.stickyLock !== null) {
    ctx.sessions.releaseConversation(attempt.stickyLock.conversationId);
  }
}

function publishStickyOutcome(
  ctx: GatewayContext,
  draft: ChatDraft,
  attempt: PreparedAttempt,
  run: PrintRunSuccess,
): void {
  const liveAccount = ctx.store.getAccount(attempt.account.id);
  const accountUsable = liveAccount !== null && liveAccount.status === "ok";
  const nowMs = ctx.clock();
  const settings = ctx.store.getSettings();
  const ttlMsOverride = settings.stickyCacheTtlMin * 60_000;
  if (attempt.useSticky && attempt.stickyLock !== null) {
    const lockValid = ctx.sessions.isLockValid(attempt.stickyLock, nowMs, ttlMsOverride);
    if (run.divergentFinal || !settings.stickyCacheEnabled || !accountUsable || !lockValid) {
      ctx.sessions.invalidateConversation(attempt.stickyLock.conversationId);
      return;
    }
    if (run.conversationId !== attempt.stickyLock.conversationId) {
      ctx.sessions.invalidateConversation(attempt.stickyLock.conversationId);
      recordStickySuccess(ctx.sessions, settings, draft, liveAccount, run, nowMs);
      return;
    }
    if (!recordStickySuccess(ctx.sessions, settings, draft, liveAccount, run, nowMs, attempt.stickyLock)) {
      ctx.sessions.invalidateConversation(attempt.stickyLock.conversationId);
    }
    return;
  }
  if (accountUsable) {
    recordStickySuccess(ctx.sessions, settings, draft, liveAccount, run, nowMs);
  }
}

async function executeAttempt(
  ctx: GatewayContext,
  draft: ChatDraft,
  settings: Settings,
  attempt: PreparedAttempt,
  onDelta: ((text: string) => void) | undefined,
): Promise<PrintRunResult> {
  try {
    return await ctx.runner.runPrintStream(attempt.account, {
      model: draft.agyModel,
      effort: draft.effort,
      prompt: attempt.prompt,
      signal: draft.signal,
      conversationId: attempt.conversationId,
      serverMode: attempt.useServer ? "server" : "no-server",
      idleTimeoutMs: ctx.runner.streamIdleTimeoutMs ?? settings.streamIdleTimeoutSec * 1000,
      onDelta,
    });
  } finally {
    releaseAttemptResources(ctx, attempt);
  }
}

/**
 * Run one chat completion with pre-output failover, sticky conversation reuse,
 * and warm-server fallback. Retries on a new account only when no delta was emitted.
 */
export async function runWithFailover(
  ctx: GatewayContext,
  draft: ChatDraft,
  onDelta: ((text: string) => void) | undefined,
): Promise<ChatExecution> {
  const state: LoopState = {
    excluded: new Set<string>(),
    attemptErrors: [],
    attemptsStarted: 0,
    leaseIndex: 0,
    lastFailure: null,
    stickyHit: null,
    stickyResolved: false,
    stickyRetried: false,
    warmFallback: false,
  };
  for (;;) {
    if (draft.signal.aborted) {
      return cancelledExecution(state.lastFailure?.account ?? null, state.attemptsStarted, state.attemptErrors);
    }
    const nowMs = ctx.clock();
    const settings = ctx.store.getSettings();
    const prepared = await prepareAttempt(ctx, draft, settings, state, nowMs);
    if (!prepared.ok) {
      return prepared.result;
    }
    const attempt = prepared.attempt;
    try {
      if (draft.signal.aborted) {
        releaseAttemptResources(ctx, attempt);
        return cancelledExecution(attempt.account, state.attemptsStarted, state.attemptErrors);
      }
      const run = await executeAttempt(ctx, draft, settings, attempt, onDelta);
      if (draft.signal.aborted) {
        if (attempt.useSticky && attempt.stickyLock !== null) {
          ctx.sessions.invalidateConversation(attempt.stickyLock.conversationId);
        }
        return cancelledExecution(attempt.account, state.attemptsStarted, state.attemptErrors);
      }
      if (run.ok) {
        publishStickyOutcome(ctx, draft, attempt, run);
        ctx.cooldownStreaks.delete(attempt.account.id);
        const used = ctx.store.recordAccountUse(attempt.account.id, new Date(ctx.clock()).toISOString()) ?? attempt.account;
        return {
          status: "success",
          account: used,
          state: streamStateFromRun(run),
          attemptsStarted: state.attemptsStarted,
          attemptErrors: state.attemptErrors,
          cacheReused: attempt.useSticky,
          conversationId: run.conversationId,
        };
      }
      if (handlePreOutputFailure(ctx, attempt.account, run, state, attempt) === "retry") {
        continue;
      }
      const message = redactAndTrim(run.error, 300);
      state.attemptErrors.push({
        accountId: attempt.account.id,
        accountAlias: attempt.account.alias,
        kind: run.kind,
        message,
      });
      applyAttemptFailure(ctx, attempt.account, run.kind, message, settings, nowMs);
      state.lastFailure = { account: attempt.account, kind: run.kind, message, code: run.code ?? null };
      if (
        run.emittedText ||
        !failoverEligibleForKind(run.kind) ||
        state.attemptsStarted - 1 >= MAX_FAILOVER_HOPS ||
        state.leaseIndex >= MAX_FAILOVER_HOPS + 4
      ) {
        return failedExecution(state.lastFailure, state.attemptsStarted, state.attemptErrors);
      }
      state.excluded.add(attempt.account.id);
    } catch (error) {
      if (attempt.useSticky && attempt.stickyLock !== null) {
        ctx.sessions.invalidateConversation(attempt.stickyLock.conversationId);
      }
      throw error;
    } finally {
      releaseStickyLock(ctx, attempt);
    }
  }
}
