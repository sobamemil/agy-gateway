const HTTP_ENTRY_TTL_MS = 12 * 60 * 60 * 1000;
const ACP_LEASE_TTL_MS = 30 * 60 * 1000;
const COMPLETED_TTL_MS = 12 * 60 * 60 * 1000;

interface Lease {
  readonly accountId: string;
  readonly startedAtMs: number;
  readonly pid: number | null;
  readonly ttlMs: number;
}

export interface ConcurrencyEntry extends Lease {
  readonly kind: "http" | "acp_turn";
}

interface AcpSession extends Lease {
  readonly lastActivityMs: number;
}

export interface ConcurrencyBeginOptions {
  readonly kind?: ConcurrencyEntry["kind"] | "acp";
  readonly pid?: number | null;
  readonly ttlMs?: number;
}

function validPid(pid: number | null | undefined): number | null {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null;
}

function lease(accountId: string, startedAtMs: number, options: ConcurrencyBeginOptions, defaultTtl: number): Lease {
  const { pid, ttlMs } = options;
  return {
    accountId, startedAtMs,
    pid: validPid(pid),
    ttlMs: ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs >= 1 ? Math.floor(ttlMs) : defaultTtl,
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function countsByAccount(leases: Iterable<Lease>): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { accountId } of leases) {
    counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
  }
  return counts;
}

/** Only HTTP requests and ACP turns consume capacity. Open sessions inform routing. */
export class ConcurrencyTracker {
  private readonly entries = new Map<string, ConcurrencyEntry>();
  private readonly sessions = new Map<string, AcpSession>();
  private readonly completed = new Map<string, number>();

  begin(key: string, accountId: string, nowMs = Date.now(), options: ConcurrencyBeginOptions = {}): boolean {
    const existing = this.entries.get(key);
    if (existing) {
      if (key.startsWith("acp-turn:") && existing.kind === "acp_turn" && existing.accountId === accountId) {
        this.refreshTurn(key, existing, nowMs, options.pid);
      }
      return false;
    }
    if (this.completed.has(key) || this.sessions.has(key)) {
      return false;
    }
    const isAcp = options.kind === "acp" || options.kind === "acp_turn" ||
      (options.kind === undefined && (key.startsWith("acp:") || key.startsWith("acp-turn:")));
    const entry = lease(accountId, nowMs, options, isAcp ? ACP_LEASE_TTL_MS : HTTP_ENTRY_TTL_MS);
    this.entries.set(key, { ...entry, kind: isAcp ? "acp_turn" : "http" });
    return true;
  }

  // A previous turn_end may have been lost. Renew the same slot with its original TTL.
  private refreshTurn(key: string, entry: ConcurrencyEntry, nowMs: number, pid: number | null | undefined): void {
    this.entries.set(key, { ...entry, startedAtMs: nowMs, pid: validPid(pid) ?? entry.pid });
  }

  end(key: string, expectedAccountId?: string): boolean {
    if (expectedAccountId !== undefined && this.entries.get(key)?.accountId !== expectedAccountId) {
      return false;
    }
    return this.entries.delete(key);
  }

  accountIdOf(key: string, nowMs = Date.now()): string | null {
    this.prune(nowMs);
    return this.entries.get(key)?.accountId ?? null;
  }

  /** Accept only the first terminal event, including a release that races startup. */
  complete(key: string, nowMs = Date.now(), expectedAccountId?: string): boolean {
    const entry = this.entries.get(key);
    if (entry && expectedAccountId !== undefined && entry.accountId !== expectedAccountId) {
      return false;
    }
    this.entries.delete(key);
    this.prune(nowMs);
    if (this.completed.has(key)) {
      return false;
    }
    this.completed.set(key, nowMs);
    return true;
  }

  beginSession(sessionId: string, accountId: string, nowMs = Date.now(), options: ConcurrencyBeginOptions = {}): boolean {
    this.prune(nowMs);
    const key = `acp:${sessionId}`;
    if (this.completed.has(key) || this.entries.has(key)) {
      return false;
    }
    const existing = this.sessions.get(key);
    if (existing) {
      return existing.accountId === accountId;
    }
    this.sessions.set(key, { ...lease(accountId, nowMs, options, ACP_LEASE_TTL_MS), lastActivityMs: nowMs });
    return true;
  }

  touchSession(sessionId: string, accountId: string, nowMs = Date.now()): boolean {
    this.prune(nowMs);
    const key = `acp:${sessionId}`;
    const session = this.sessions.get(key);
    if (session?.accountId !== accountId) {
      return false;
    }
    this.sessions.set(key, { ...session, lastActivityMs: nowMs });
    return true;
  }

  sessionAccountIdOf(sessionId: string, nowMs = Date.now()): string | null {
    this.prune(nowMs);
    const key = `acp:${sessionId}`;
    return this.sessions.get(key)?.accountId ?? this.entries.get(key)?.accountId ?? null;
  }

  endSession(sessionId: string, expectedAccountId?: string): boolean {
    const key = `acp:${sessionId}`;
    const session = this.sessions.get(key);
    if (session && expectedAccountId !== undefined && session.accountId !== expectedAccountId) {
      return false;
    }
    this.end(`acp-turn:${sessionId}`, expectedAccountId);
    return this.sessions.delete(key);
  }

  completeSession(sessionId: string, nowMs = Date.now(), expectedAccountId?: string): boolean {
    const owner = this.sessionAccountIdOf(sessionId, nowMs);
    if (owner !== null && expectedAccountId !== undefined && owner !== expectedAccountId) {
      return false;
    }
    this.endSession(sessionId, expectedAccountId);
    return this.complete(`acp:${sessionId}`, nowMs, expectedAccountId);
  }

  private prune(nowMs: number): void {
    for (const [key, session] of this.sessions) {
      if (nowMs - session.lastActivityMs > session.ttlMs || (session.pid !== null && !isProcessAlive(session.pid))) {
        this.endSession(key.slice("acp:".length));
      }
    }
    for (const [key, entry] of this.entries) {
      if (nowMs - entry.startedAtMs > entry.ttlMs ||
          (entry.kind === "acp_turn" && entry.pid !== null && !isProcessAlive(entry.pid))) {
        this.entries.delete(key);
      }
    }
    for (const [key, completedAtMs] of this.completed) {
      if (nowMs - completedAtMs > COMPLETED_TTL_MS) {
        this.completed.delete(key);
      }
    }
  }

  snapshot(nowMs = Date.now()): ReadonlyMap<string, number> {
    this.prune(nowMs);
    return countsByAccount(this.entries.values());
  }

  sessionSnapshot(nowMs = Date.now()): ReadonlyMap<string, number> {
    this.prune(nowMs);
    return countsByAccount(this.sessions.values());
  }

  count(accountId: string, nowMs = Date.now()): number {
    return this.snapshot(nowMs).get(accountId) ?? 0;
  }

  total(nowMs = Date.now()): number {
    this.prune(nowMs);
    return this.entries.size;
  }
}
