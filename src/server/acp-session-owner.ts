import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isSafeConversationId } from "../acp/selection.js";
import { redactAndTrim } from "../core/redact.js";
import { compareAccountOrder, computeEffectiveRemainingPct, cooldownRemainingForBucketMs } from "../core/router.js";
import type { Account, ResolvedBucket } from "../core/types.js";

export { isSafeConversationId } from "../acp/selection.js";

export type SessionOwnerResolution =
  | { readonly ok: false; readonly reason: "session_not_found" | "owner_excluded" | "owner_ineligible" | "owner_cooling_down"; readonly retryAfterMs: number | null; readonly detail: string }
  | { readonly ok: true; readonly account: Account; readonly alreadySelected: boolean; readonly effectiveRemainingPct: number | null; readonly unknownQuota: boolean };

interface SessionMatch {
  readonly account: Account;
  readonly tier: 1 | 2;
  readonly mtimeMs: number;
  readonly eligible: boolean;
}

function lstatSafe(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

function inspectAccountSession(homePath: string, sessionId: string): { readonly tier: 1 | 2; readonly mtimeMs: number } | null {
  const cliRoot = join(homePath, ".gemini", "antigravity-cli");
  const dbPath = join(cliRoot, "conversations", `${sessionId}.db`);
  const dbStat = lstatSafe(dbPath);
  if (dbStat !== null && !dbStat.isSymbolicLink() && dbStat.isFile()) {
    const walStat = lstatSafe(`${dbPath}-wal`);
    const walMtime = walStat !== null && !walStat.isSymbolicLink() && walStat.isFile() ? walStat.mtimeMs : 0;
    return { tier: 2, mtimeMs: Math.max(dbStat.mtimeMs, walMtime) };
  }

  const brainStat = lstatSafe(join(cliRoot, "brain", sessionId));
  const brainMtime = brainStat !== null && !brainStat.isSymbolicLink() && brainStat.isDirectory() ? brainStat.mtimeMs : null;
  const annotationStat = lstatSafe(join(cliRoot, "annotations", `${sessionId}.pbtxt`));
  const annotationMtime =
    annotationStat !== null && !annotationStat.isSymbolicLink() && annotationStat.isFile() ? annotationStat.mtimeMs : null;
  if (brainMtime === null && annotationMtime === null) {
    return null;
  }
  return { tier: 1, mtimeMs: Math.max(brainMtime ?? 0, annotationMtime ?? 0) };
}

/**
 * Locate the registered account whose homePath owns a conversation session.
 * Prefers primary conversation SQLite DBs over brain/annotations artifacts, then most recent mtime.
 */
export function findSessionOwner(
  accounts: readonly Account[],
  sessionId: string,
  bucket: ResolvedBucket,
  nowMs: number,
): Account | null {
  if (!isSafeConversationId(sessionId)) {
    return null;
  }
  const matches: SessionMatch[] = [];
  for (const account of accounts) {
    const found = inspectAccountSession(account.homePath, sessionId);
    if (found === null) {
      continue;
    }
    const eligible = account.status === "ok" && cooldownRemainingForBucketMs(account, bucket, nowMs) === 0;
    matches.push({ account, tier: found.tier, mtimeMs: found.mtimeMs, eligible });
  }
  if (matches.length === 0) {
    return null;
  }
  matches.sort((left, right) =>
    right.tier - left.tier ||
    right.mtimeMs - left.mtimeMs ||
    Number(right.eligible) - Number(left.eligible) ||
    compareAccountOrder(left.account, right.account),
  );
  return matches[0].account;
}

/** Resolve and validate the account owning an ACP conversation for session/load routing. */
export function resolveSessionOwner(input: {
  readonly accounts: readonly Account[];
  readonly resumeSessionId: string;
  readonly currentAccountId: string | null;
  readonly excludeAccountIds: ReadonlySet<string>;
  readonly bucket: ResolvedBucket;
  readonly nowMs: number;
}): SessionOwnerResolution {
  const owner = findSessionOwner(input.accounts, input.resumeSessionId, input.bucket, input.nowMs);
  if (owner === null) {
    return {
      ok: false,
      reason: "session_not_found",
      retryAfterMs: null,
      detail: "No registered account contains this ACP session.",
    };
  }
  if (input.excludeAccountIds.has(owner.id)) {
    return {
      ok: false,
      reason: "owner_excluded",
      retryAfterMs: null,
      detail: `Session belongs to account "${owner.alias}", which is excluded from routing.`,
    };
  }
  if (owner.status !== "ok") {
    const statusNote = owner.statusReason ? ` (${redactAndTrim(owner.statusReason, 120)})` : "";
    return {
      ok: false,
      reason: "owner_ineligible",
      retryAfterMs: null,
      detail: `Session belongs to account "${owner.alias}", which is currently ${owner.status}${statusNote}.`,
    };
  }
  const cooldownMs = cooldownRemainingForBucketMs(owner, input.bucket, input.nowMs);
  if (cooldownMs > 0) {
    return {
      ok: false,
      reason: "owner_cooling_down",
      retryAfterMs: cooldownMs,
      detail: `Session belongs to account "${owner.alias}", which is cooling down after rate-limit errors.`,
    };
  }
  const effectiveRemainingPct = computeEffectiveRemainingPct(owner.quota, input.bucket);
  return {
    ok: true,
    account: owner,
    alreadySelected: input.currentAccountId !== null && owner.id === input.currentAccountId,
    effectiveRemainingPct,
    unknownQuota: effectiveRemainingPct === null,
  };
}
