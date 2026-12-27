import type { PrintRunSuccess } from "../cli/agy-runner.js";
import { INITIAL_AGY_STREAM_STATE, type AgyStreamState } from "../core/openai-format.js";
import { computeCooldownMs } from "../core/router.js";
import type {
  Account,
  AgyErrorKind,
  AttemptError,
  SelectionFailure,
  Settings,
} from "../core/types.js";
import type { GatewayContext } from "./context.js";

export interface FailedExecution {
  readonly status: "failed";
  readonly kind: AgyErrorKind;
  readonly httpStatus: number;
  readonly errorType: string;
  readonly code: string;
  readonly message: string;
  readonly accountId: string | null;
  readonly accountAlias: string | null;
  readonly attemptsStarted: number;
  readonly attemptErrors: readonly AttemptError[];
}

export interface SuccessExecution {
  readonly status: "success";
  readonly account: Account;
  readonly state: AgyStreamState;
  readonly attemptsStarted: number;
  readonly attemptErrors: readonly AttemptError[];
  readonly cacheReused: boolean;
  readonly conversationId: string | null;
}

export interface CancelledExecution {
  readonly status: "cancelled";
  readonly accountId: string | null;
  readonly accountAlias: string | null;
  readonly attemptsStarted: number;
  readonly attemptErrors: readonly AttemptError[];
}

export type ChatExecution = SuccessExecution | FailedExecution | CancelledExecution;

export interface LastFailure {
  readonly account: Account;
  readonly kind: AgyErrorKind;
  readonly message: string;
  readonly code: string | null;
}

export function errorTypeForKind(kind: AgyErrorKind): string {
  switch (kind) {
    case "rate_limit": {
      return "rate_limit_error";
    }
    case "authentication": {
      return "authentication_error";
    }
    case "tos_violation":
    case "validation_required": {
      return "permission_error";
    }
    case "transient":
    case "unknown": {
      return "api_error";
    }
  }
}

export function httpStatusForKind(kind: AgyErrorKind): number {
  switch (kind) {
    case "rate_limit": {
      return 429;
    }
    case "transient": {
      return 503;
    }
    case "authentication":
    case "validation_required":
    case "tos_violation":
    case "unknown": {
      return 502;
    }
  }
}

export function selectionFailureExecution(
  selection: SelectionFailure,
  attemptErrors: readonly AttemptError[],
): FailedExecution {
  const isCapacityLimit =
    selection.reason === "all_exhausted" ||
    selection.reason === "all_cooling_down" ||
    selection.reason === "all_at_capacity";
  const retrySuffix =
    selection.retryAfterMs === null || selection.retryAfterMs <= 0
      ? ""
      : ` Retry after about ${Math.ceil(selection.retryAfterMs / 1000)} seconds.`;
  return {
    status: "failed",
    kind: isCapacityLimit ? "rate_limit" : "transient",
    httpStatus: isCapacityLimit ? 429 : 503,
    errorType: isCapacityLimit ? "rate_limit_error" : "api_error",
    code: selection.reason,
    message: `${selection.detail}${retrySuffix}`,
    accountId: null,
    accountAlias: null,
    attemptsStarted: 0,
    attemptErrors,
  };
}

export function failedExecution(
  last: LastFailure,
  attemptsStarted: number,
  attemptErrors: readonly AttemptError[],
): FailedExecution {
  return {
    status: "failed",
    kind: last.kind,
    httpStatus: httpStatusForKind(last.kind),
    errorType: errorTypeForKind(last.kind),
    code: last.code ?? last.kind,
    message: last.message,
    accountId: last.account.id,
    accountAlias: last.account.alias,
    attemptsStarted,
    attemptErrors,
  };
}

export function cancelledExecution(
  account: Account | null,
  attemptsStarted: number,
  attemptErrors: readonly AttemptError[],
): CancelledExecution {
  return {
    status: "cancelled",
    accountId: account?.id ?? null,
    accountAlias: account?.alias ?? null,
    attemptsStarted,
    attemptErrors,
  };
}

export function streamStateFromRun(run: PrintRunSuccess): AgyStreamState {
  return {
    ...INITIAL_AGY_STREAM_STATE,
    text: run.text,
    usage: run.usage,
    resultStatus: run.status,
    resultResponse: run.text,
    hasResult: true,
    divergentFinal: run.divergentFinal,
    sawInit: true,
    conversationId: run.conversationId,
  };
}

export function applyAttemptFailure(
  ctx: GatewayContext,
  account: Account,
  kind: AgyErrorKind,
  message: string,
  settings: Settings,
  nowMs: number,
): void {
  const status = ctx.store.getAccount(account.id)?.status;
  if (!status || status === "paused" || status === "disabled" || status === "tos_error") {
    return;
  }
  const nowIso = new Date(nowMs).toISOString();
  switch (kind) {
    case "rate_limit": {
      const streak = (ctx.cooldownStreaks.get(account.id) ?? 0) + 1;
      ctx.cooldownStreaks.set(account.id, streak);
      const cooldownMs = computeCooldownMs(streak, settings.defaultCooldownMin);
      ctx.store.recordAccountCooldown(account.id, new Date(nowMs + cooldownMs).toISOString(), message, nowIso);
      return;
    }
    case "authentication":
    case "validation_required": {
      ctx.store.setAccountStatus(account.id, "needs_login", message, nowIso);
      return;
    }
    case "tos_violation": {
      ctx.store.setAccountStatus(account.id, "tos_error", message, nowIso);
      return;
    }
    case "transient":
    case "unknown": {
      ctx.store.updateAccount(account.id, { lastError: message }, nowIso);
      return;
    }
  }
}
