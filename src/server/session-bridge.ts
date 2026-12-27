import type { EffortLevel } from "../core/openai-format.js";

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_TTL_MS = 30 * 60_000;

export interface StickyCacheEntry {
  readonly accountId: string;
  readonly conversationId: string;
  readonly model: string;
  readonly effort: EffortLevel | null;
  readonly messageCount: number;
  readonly prefixRootHash: string;
  readonly fullPrefixHash: string;
  readonly lastUsedAt: number;
}

export interface StickyRecordInput {
  readonly accountId: string;
  readonly conversationId: string;
  readonly model: string;
  readonly effort: EffortLevel | null;
  readonly messageCount: number;
  readonly prefixRootHash?: string;
  readonly fullPrefixHash?: string;
  readonly lastUsedAt?: number;
}

export interface StickyCacheStats {
  readonly size: number;
  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly expirations: number;
}

export interface StickyGenerationStats {
  readonly trackedConversations: number;
  readonly trackedAccounts: number;
  readonly inFlight: number;
}

export interface StickyLock {
  readonly conversationId: string;
  readonly accountId: string;
  readonly generation: number;
  readonly accountGeneration: number;
  readonly globalGeneration: number;
  readonly lastUsedAt: number;
  readonly ttlMs: number;
}

export interface SessionBridgeOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
}

function sameEntryIdentity(left: StickyCacheEntry, right: StickyCacheEntry): boolean {
  return (
    left.accountId === right.accountId &&
    left.conversationId === right.conversationId &&
    left.model === right.model &&
    (left.effort ?? null) === (right.effort ?? null) &&
    left.messageCount === right.messageCount &&
    left.prefixRootHash === right.prefixRootHash &&
    left.fullPrefixHash === right.fullPrefixHash
  );
}

/**
 * Bounded LRU + TTL map from conversation lookup key to the pinned isolated account and
 * agy conversation id. Generation maps are bounded to active entries and in-flight locks.
 */
export class SessionBridge {
  private readonly entries = new Map<string, StickyCacheEntry>();
  private readonly inFlightConversations = new Set<string>();
  private readonly inFlightStickyByConv = new Map<string, string>();
  private readonly inFlightStickyAccounts = new Map<string, number>();
  private readonly conversationGenerations = new Map<string, number>();
  private readonly invalidatedAccounts = new Map<string, number>();
  private nextConversationGen = 1;
  private nextAccountGen = 1;
  private globalGeneration = 0;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private expirations = 0;

  constructor(options: SessionBridgeOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_TTL_MS));
  }

  lookup(keys: readonly string[], nowMs: number, ttlMsOverride?: number): StickyCacheEntry | null {
    const ttlMs = this.effectiveTtlMs(ttlMsOverride);
    this.pruneExpired(nowMs, ttlMs);
    for (const key of keys) {
      if (key.length === 0) {
        continue;
      }
      const entry = this.entries.get(key);
      if (entry === undefined) {
        continue;
      }
      const refreshed: StickyCacheEntry = { ...entry, lastUsedAt: nowMs };
      this.entries.delete(key);
      this.entries.set(key, refreshed);
      this.hits += 1;
      return refreshed;
    }
    this.misses += 1;
    return null;
  }

  record(nextKeys: string | readonly string[], entry: StickyRecordInput, nowMs: number): void {
    const keys = (typeof nextKeys === "string" ? [nextKeys] : [...nextKeys]).filter((key) => key.length > 0);
    if (keys.length === 0 || entry.conversationId.length === 0) {
      return;
    }
    const stored: StickyCacheEntry = {
      accountId: entry.accountId,
      conversationId: entry.conversationId,
      model: entry.model,
      effort: entry.effort,
      messageCount: entry.messageCount,
      prefixRootHash: entry.prefixRootHash ?? "",
      fullPrefixHash: entry.fullPrefixHash ?? "",
      lastUsedAt: entry.lastUsedAt ?? nowMs,
    };
    const affectedConvs = new Set<string>([entry.conversationId]);
    const affectedAccounts = new Set<string>([entry.accountId]);
    // Advancing a conversation replaces every older key for that conversation so branching
    // from an earlier turn never resumes an already-advanced agy conversation.
    for (const [existingKey, existing] of this.entries) {
      if (existing.conversationId === entry.conversationId) {
        this.entries.delete(existingKey);
        affectedAccounts.add(existing.accountId);
      }
    }
    for (const key of new Set(keys)) {
      const displaced = this.entries.get(key);
      if (displaced !== undefined) {
        affectedConvs.add(displaced.conversationId);
        affectedAccounts.add(displaced.accountId);
      }
      this.entries.delete(key);
      this.entries.set(key, stored);
    }
    for (const convId of affectedConvs) {
      this.bumpGenerationIfReferenced(convId);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) {
        break;
      }
      const evicted = this.entries.get(oldest.value);
      this.entries.delete(oldest.value);
      this.evictions += 1;
      if (evicted !== undefined) {
        affectedConvs.add(evicted.conversationId);
        affectedAccounts.add(evicted.accountId);
        this.bumpGenerationIfInFlight(evicted.conversationId);
      }
    }
    this.pruneUnreferencedGenerations(affectedConvs, affectedAccounts);
  }

  invalidateConversation(conversationId: string): number {
    const affectedAccounts = new Set<string>();
    const removed = this.removeWhere((entry) => {
      if (entry.conversationId === conversationId) {
        affectedAccounts.add(entry.accountId);
        return true;
      }
      return false;
    });
    const inFlightAccount = this.inFlightStickyByConv.get(conversationId);
    if (inFlightAccount !== undefined) {
      affectedAccounts.add(inFlightAccount);
    }
    if (this.inFlightConversations.has(conversationId)) {
      this.bumpGeneration(conversationId);
    } else {
      this.conversationGenerations.delete(conversationId);
    }
    this.pruneUnreferencedAccounts(affectedAccounts);
    return removed;
  }

  invalidateAccount(accountId: string): number {
    const affectedConvs = new Set<string>();
    const removed = this.removeWhere((entry) => {
      if (entry.accountId === accountId) {
        affectedConvs.add(entry.conversationId);
        return true;
      }
      return false;
    });
    if ((this.inFlightStickyAccounts.get(accountId) ?? 0) > 0) {
      this.bumpAccountGeneration(accountId);
    } else {
      this.invalidatedAccounts.delete(accountId);
    }
    this.pruneUnreferencedConversations(affectedConvs);
    return removed;
  }

  tryAcquireSticky(
    keys: readonly string[],
    candidate: StickyCacheEntry,
    nowMs: number,
    ttlMsOverride?: number,
  ): StickyLock | null {
    if (
      candidate.conversationId.length === 0 ||
      candidate.accountId.length === 0 ||
      this.inFlightConversations.has(candidate.conversationId)
    ) {
      return null;
    }
    const ttlMs = this.effectiveTtlMs(ttlMsOverride);
    if (nowMs - candidate.lastUsedAt > ttlMs) {
      return null;
    }
    this.pruneExpired(nowMs, ttlMs);
    const matchesCurrent = keys.some((key) => {
      if (key.length === 0) {
        return false;
      }
      const existing = this.entries.get(key);
      return existing !== undefined && sameEntryIdentity(existing, candidate);
    });
    if (!matchesCurrent) {
      return null;
    }
    this.inFlightConversations.add(candidate.conversationId);
    this.inFlightStickyByConv.set(candidate.conversationId, candidate.accountId);
    this.inFlightStickyAccounts.set(
      candidate.accountId,
      (this.inFlightStickyAccounts.get(candidate.accountId) ?? 0) + 1,
    );
    const generation = this.ensureConversationGeneration(candidate.conversationId);
    const accountGeneration = this.ensureAccountGeneration(candidate.accountId);
    return {
      conversationId: candidate.conversationId,
      accountId: candidate.accountId,
      generation,
      accountGeneration,
      globalGeneration: this.globalGeneration,
      lastUsedAt: candidate.lastUsedAt,
      ttlMs,
    };
  }

  isLockValid(lock: StickyLock, nowMs?: number, ttlMsOverride?: number): boolean {
    if (!this.inFlightConversations.has(lock.conversationId)) {
      return false;
    }
    if (nowMs !== undefined) {
      const ttlMs = this.publicationTtlMs(lock, ttlMsOverride);
      if (nowMs - lock.lastUsedAt > ttlMs) {
        return false;
      }
    }
    if (this.globalGeneration !== lock.globalGeneration) {
      return false;
    }
    if (this.invalidatedAccounts.get(lock.accountId) !== lock.accountGeneration) {
      return false;
    }
    return this.conversationGenerations.get(lock.conversationId) === lock.generation;
  }

  recordWithLock(
    lock: StickyLock,
    nextKeys: string | readonly string[],
    entry: StickyRecordInput,
    nowMs: number,
    ttlMsOverride?: number,
  ): boolean {
    if (
      !this.isLockValid(lock, nowMs, ttlMsOverride) ||
      entry.conversationId !== lock.conversationId ||
      entry.accountId !== lock.accountId
    ) {
      return false;
    }
    this.record(nextKeys, entry, nowMs);
    return true;
  }

  tryAcquireConversation(conversationId: string): boolean {
    if (conversationId.length === 0 || this.inFlightConversations.has(conversationId)) {
      return false;
    }
    this.inFlightConversations.add(conversationId);
    return true;
  }

  isConversationInFlight(conversationId: string): boolean {
    return this.inFlightConversations.has(conversationId);
  }

  releaseConversation(conversationId: string): void {
    this.inFlightConversations.delete(conversationId);
    const accountId = this.inFlightStickyByConv.get(conversationId);
    if (accountId !== undefined) {
      this.inFlightStickyByConv.delete(conversationId);
      const nextCount = (this.inFlightStickyAccounts.get(accountId) ?? 0) - 1;
      if (nextCount > 0) {
        this.inFlightStickyAccounts.set(accountId, nextCount);
      } else {
        this.inFlightStickyAccounts.delete(accountId);
        this.pruneUnreferencedAccounts(new Set([accountId]));
      }
    }
    this.pruneUnreferencedConversations(new Set([conversationId]));
  }

  clear(): void {
    this.entries.clear();
    this.inFlightConversations.clear();
    this.inFlightStickyByConv.clear();
    this.inFlightStickyAccounts.clear();
    this.conversationGenerations.clear();
    this.invalidatedAccounts.clear();
    this.globalGeneration += 1;
  }

  getStats(): StickyCacheStats {
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      expirations: this.expirations,
    };
  }

  getGenerationStats(): StickyGenerationStats {
    return {
      trackedConversations: this.conversationGenerations.size,
      trackedAccounts: this.invalidatedAccounts.size,
      inFlight: this.inFlightConversations.size,
    };
  }

  private effectiveTtlMs(ttlMsOverride?: number): number {
    return ttlMsOverride === undefined ? this.ttlMs : Math.max(1, Math.floor(ttlMsOverride));
  }

  private publicationTtlMs(lock: StickyLock, ttlMsOverride?: number): number {
    if (ttlMsOverride === undefined) {
      return lock.ttlMs;
    }
    return Math.min(lock.ttlMs, this.effectiveTtlMs(ttlMsOverride));
  }

  private pruneExpired(nowMs: number, ttlMs: number): void {
    const affectedConvs = new Set<string>();
    const affectedAccounts = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (nowMs - entry.lastUsedAt > ttlMs) {
        this.entries.delete(key);
        this.expirations += 1;
        affectedConvs.add(entry.conversationId);
        affectedAccounts.add(entry.accountId);
        this.bumpGenerationIfInFlight(entry.conversationId);
      }
    }
    if (affectedConvs.size > 0 || affectedAccounts.size > 0) {
      this.pruneUnreferencedGenerations(affectedConvs, affectedAccounts);
    }
  }

  private ensureConversationGeneration(conversationId: string): number {
    const existing = this.conversationGenerations.get(conversationId);
    if (existing !== undefined) {
      return existing;
    }
    const created = this.nextConversationGen;
    this.nextConversationGen += 1;
    this.conversationGenerations.set(conversationId, created);
    return created;
  }

  private ensureAccountGeneration(accountId: string): number {
    const existing = this.invalidatedAccounts.get(accountId);
    if (existing !== undefined) {
      return existing;
    }
    const created = this.nextAccountGen;
    this.nextAccountGen += 1;
    this.invalidatedAccounts.set(accountId, created);
    return created;
  }

  private bumpGeneration(conversationId: string): void {
    const next = this.nextConversationGen;
    this.nextConversationGen += 1;
    this.conversationGenerations.set(conversationId, next);
  }

  private bumpAccountGeneration(accountId: string): void {
    const next = this.nextAccountGen;
    this.nextAccountGen += 1;
    this.invalidatedAccounts.set(accountId, next);
  }

  private bumpGenerationIfInFlight(conversationId: string): void {
    if (this.inFlightConversations.has(conversationId)) {
      this.bumpGeneration(conversationId);
    }
  }

  private bumpGenerationIfReferenced(conversationId: string): void {
    if (this.inFlightConversations.has(conversationId) || this.conversationGenerations.has(conversationId)) {
      this.bumpGeneration(conversationId);
    }
  }

  private hasEntryForConversation(conversationId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.conversationId === conversationId) {
        return true;
      }
    }
    return false;
  }

  private hasEntryForAccount(accountId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.accountId === accountId) {
        return true;
      }
    }
    return false;
  }

  private pruneUnreferencedConversations(conversationIds: ReadonlySet<string>): void {
    for (const conversationId of conversationIds) {
      if (!this.inFlightConversations.has(conversationId) && !this.hasEntryForConversation(conversationId)) {
        this.conversationGenerations.delete(conversationId);
      }
    }
  }

  private pruneUnreferencedAccounts(accountIds: ReadonlySet<string>): void {
    for (const accountId of accountIds) {
      if ((this.inFlightStickyAccounts.get(accountId) ?? 0) === 0 && !this.hasEntryForAccount(accountId)) {
        this.invalidatedAccounts.delete(accountId);
      }
    }
  }

  private pruneUnreferencedGenerations(
    conversationIds: ReadonlySet<string>,
    accountIds: ReadonlySet<string>,
  ): void {
    this.pruneUnreferencedConversations(conversationIds);
    this.pruneUnreferencedAccounts(accountIds);
  }

  private removeWhere(predicate: (entry: StickyCacheEntry) => boolean): number {
    let removed = 0;
    const bumped = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (predicate(entry)) {
        this.entries.delete(key);
        removed += 1;
        if (!bumped.has(entry.conversationId)) {
          bumped.add(entry.conversationId);
          this.bumpGenerationIfInFlight(entry.conversationId);
        }
      }
    }
    return removed;
  }
}
