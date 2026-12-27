const HTTP_ENTRY_TTL_MS = 12 * 60 * 60 * 1000;
const ACP_LEASE_TTL_MS = 30 * 60 * 1000;
const COMPLETED_TTL_MS = 12 * 60 * 60 * 1000;

export interface ConcurrencyEntry {
  readonly accountId: string;
  readonly startedAtMs: number;
  readonly kind: "http" | "acp";
  readonly pid: number | null;
  readonly ttlMs: number;
}

export interface ConcurrencyBeginOptions {
  readonly kind?: "http" | "acp";
  readonly pid?: number | null;
  readonly ttlMs?: number;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * In-memory active work tracker shared by OpenAI requests and ACP sessions.
 * Keys are idempotent: repeated start events never double-count a session.
 */
export class ConcurrencyTracker {
  private readonly entries = new Map<string, ConcurrencyEntry>();
  private readonly completed = new Map<string, number>();

  /** Returns true when the key was newly added, false for a duplicate start event. */
  begin(
    key: string,
    accountId: string,
    nowMs: number = Date.now(),
    options: ConcurrencyBeginOptions = {},
  ): boolean {
    if (this.entries.has(key) || this.completed.has(key)) {
      return false;
    }
    const kind = options.kind ?? (key.startsWith("acp:") ? "acp" : "http");
    const defaultTtlMs = kind === "acp" ? ACP_LEASE_TTL_MS : HTTP_ENTRY_TTL_MS;
    const ttlMs =
      options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.floor(options.ttlMs)
        : defaultTtlMs;
    const pid =
      typeof options.pid === "number" && Number.isInteger(options.pid) && options.pid > 0 ? options.pid : null;
    this.entries.set(key, { accountId, startedAtMs: nowMs, kind, pid, ttlMs });
    return true;
  }

  end(key: string, expectedAccountId?: string): boolean {
    if (expectedAccountId !== undefined) {
      const existing = this.entries.get(key);
      if (existing !== undefined && existing.accountId !== expectedAccountId) {
        return false;
      }
    }
    return this.entries.delete(key);
  }

  accountIdOf(key: string, nowMs: number = Date.now()): string | null {
    this.prune(nowMs);
    return this.entries.get(key)?.accountId ?? null;
  }

  /** End an active entry and return true only for the first terminal event for that key. */
  complete(key: string, nowMs: number = Date.now(), expectedAccountId?: string): boolean {
    if (expectedAccountId !== undefined) {
      const existing = this.entries.get(key);
      if (existing !== undefined && existing.accountId !== expectedAccountId) {
        return false;
      }
    }
    this.entries.delete(key);
    this.prune(nowMs);
    if (this.completed.has(key)) {
      return false;
    }
    this.completed.set(key, nowMs);
    return true;
  }

  private isStale(entry: ConcurrencyEntry, nowMs: number): boolean {
    if (nowMs - entry.startedAtMs > entry.ttlMs) {
      return true;
    }
    return entry.kind === "acp" && entry.pid !== null && !isProcessAlive(entry.pid);
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (this.isStale(entry, nowMs)) {
        this.entries.delete(key);
      }
    }
    for (const [key, completedAtMs] of this.completed) {
      if (nowMs - completedAtMs > COMPLETED_TTL_MS) {
        this.completed.delete(key);
      }
    }
  }

  snapshot(nowMs: number = Date.now()): ReadonlyMap<string, number> {
    this.prune(nowMs);
    const counts = new Map<string, number>();
    for (const entry of this.entries.values()) {
      counts.set(entry.accountId, (counts.get(entry.accountId) ?? 0) + 1);
    }
    return counts;
  }

  count(accountId: string, nowMs: number = Date.now()): number {
    return this.snapshot(nowMs).get(accountId) ?? 0;
  }

  total(nowMs: number = Date.now()): number {
    this.prune(nowMs);
    return this.entries.size;
  }
}
