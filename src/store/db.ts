import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { redactAndTrim } from "../core/redact.js";
import {
  DEFAULT_SETTINGS,
  type Account,
  type AccountStatus,
  type AccountUpdate,
  type CreateAccountInput,
  type NewRequestLog,
  type QuotaSnapshot,
  type RequestLog,
  type Settings,
} from "../core/types.js";
import { rowToAccount, rowToRequestLog, settingsFromRows, type SqlRow } from "./rows.js";

export const DEFAULT_DB_PATH = join(homedir(), ".agy-gateway", "state.db");
export const MAX_LOG_ROWS = 5000;
const PRIORITY_STEP = 10;
const DEFAULT_LOG_LIMIT = 100;
const MAX_LOG_LIMIT = 500;
const PRAGMA_BUSY_TIMEOUT_MS = 5000;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  alias TEXT NOT NULL UNIQUE,
  email TEXT,
  plan_label TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('host', 'isolated')),
  home_path TEXT NOT NULL,
  proxy_url TEXT,
  priority INTEGER NOT NULL,
  status TEXT NOT NULL,
  status_reason TEXT,
  cooldown_until TEXT,
  cooldown_started_at TEXT,
  quota_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT,
  last_refresh_at TEXT,
  last_error TEXT,
  request_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS request_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  interface TEXT NOT NULL,
  model TEXT,
  bucket TEXT,
  account_id TEXT,
  account_alias TEXT,
  status TEXT NOT NULL,
  http_status INTEGER,
  latency_ms INTEGER,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_reused INTEGER NOT NULL DEFAULT 0,
  failover_attempts INTEGER NOT NULL DEFAULT 0,
  attempt_errors TEXT NOT NULL DEFAULT '[]',
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_request_logs_request_id ON request_logs(request_id);
CREATE INDEX IF NOT EXISTS idx_request_logs_account_id ON request_logs(account_id, id DESC);
`;

export interface GatewayStoreOptions {
  readonly dbPath?: string;
  readonly maxLogRows?: number;
}

export interface UsageRefreshPatch {
  readonly email?: string | null;
  readonly status?: AccountStatus;
  readonly statusReason: string | null;
  readonly quota?: QuotaSnapshot | null;
  readonly lastRefreshAt: string | null;
  readonly lastError: string | null;
}

export interface LogQueryOptions {
  readonly limit?: number;
  readonly accountId?: string | null;
  readonly status?: string | null;
  readonly interfaceName?: string | null;
}

export interface LogTotals {
  readonly requests: number;
  readonly failures: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly stickyReuseCount: number;
  readonly totalCacheReadTokens: number;
  readonly cacheHitRatePct: number;
}

const ACCOUNT_COLUMN_MIGRATIONS: readonly { readonly name: string; readonly ddl: string }[] = [
  { name: "cooldown_started_at", ddl: "ALTER TABLE accounts ADD COLUMN cooldown_started_at TEXT" },
  { name: "plan_label", ddl: "ALTER TABLE accounts ADD COLUMN plan_label TEXT" },
];

const LOG_COLUMN_MIGRATIONS: readonly { readonly name: string; readonly ddl: string }[] = [
  { name: "cache_read_tokens", ddl: "ALTER TABLE request_logs ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0" },
  { name: "cache_reused", ddl: "ALTER TABLE request_logs ADD COLUMN cache_reused INTEGER NOT NULL DEFAULT 0" },
];

function migrateTableColumns(
  db: DatabaseSync,
  table: "request_logs" | "accounts",
  migrations: readonly { readonly name: string; readonly ddl: string }[],
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[];
  const existing = new Set(columns.map((column) => (typeof column.name === "string" ? column.name : "")));
  for (const migration of migrations) {
    if (!existing.has(migration.name)) {
      db.exec(migration.ddl);
    }
  }
}

export type ReorderResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

function prepareDatabaseFile(dbPath: string): void {
  if (dbPath === ":memory:") {
    return;
  }
  const directory = dirname(dbPath);
  if (!existsSync(directory)) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  if (existsSync(dbPath)) {
    chmodSync(dbPath, 0o600);
  }
}

function accountUpdateColumns(patch: AccountUpdate, nowIso: string): Array<{ column: string; value: SQLInputValue }> {
  const columns: Array<{ column: string; value: SQLInputValue }> = [];
  if (patch.alias !== undefined) {
    columns.push({ column: "alias", value: patch.alias });
  }
  if (patch.email !== undefined) {
    columns.push({ column: "email", value: patch.email });
  }
  if (patch.planLabel !== undefined) {
    columns.push({ column: "plan_label", value: patch.planLabel });
  }
  if (patch.proxyUrl !== undefined) {
    columns.push({ column: "proxy_url", value: patch.proxyUrl });
  }
  if (patch.status !== undefined) {
    columns.push({ column: "status", value: patch.status });
  }
  if (patch.statusReason !== undefined) {
    columns.push({ column: "status_reason", value: patch.statusReason });
  }
  if (patch.cooldownUntil !== undefined) {
    columns.push({ column: "cooldown_until", value: patch.cooldownUntil });
    columns.push({
      column: "cooldown_started_at",
      value: patch.cooldownUntil === null ? null : (patch.cooldownStartedAt ?? nowIso),
    });
  } else if (patch.cooldownStartedAt !== undefined) {
    columns.push({ column: "cooldown_started_at", value: patch.cooldownStartedAt });
  }
  if (patch.quota !== undefined) {
    columns.push({ column: "quota_json", value: patch.quota === null ? null : JSON.stringify(patch.quota) });
  }
  if (patch.lastUsedAt !== undefined) {
    columns.push({ column: "last_used_at", value: patch.lastUsedAt });
  }
  if (patch.lastRefreshAt !== undefined) {
    columns.push({ column: "last_refresh_at", value: patch.lastRefreshAt });
  }
  if (patch.lastError !== undefined) {
    columns.push({ column: "last_error", value: patch.lastError === null ? null : redactAndTrim(patch.lastError, 1000) });
  }
  return columns;
}

export class GatewayStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly maxLogRows: number;

  constructor(options: GatewayStoreOptions = {}) {
    this.dbPath = options.dbPath ?? DEFAULT_DB_PATH;
    this.maxLogRows = Math.max(1, Math.floor(options.maxLogRows ?? MAX_LOG_ROWS));
    prepareDatabaseFile(this.dbPath);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${PRAGMA_BUSY_TIMEOUT_MS};`);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA_SQL);
    migrateTableColumns(this.db, "request_logs", LOG_COLUMN_MIGRATIONS);
    migrateTableColumns(this.db, "accounts", ACCOUNT_COLUMN_MIGRATIONS);
    if (this.dbPath !== ":memory:") {
      chmodSync(this.dbPath, 0o600);
    }
    this.seedSettings();
  }

  close(): void {
    this.db.close();
  }

  private seedSettings(): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      insert.run(key, JSON.stringify(value));
    }
  }

  getSettings(): Settings {
    const rows = this.db.prepare("SELECT key, value FROM settings").all() as SqlRow[];
    return settingsFromRows(rows);
  }

  saveSettings(settings: Settings): void {
    const upsert = this.db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [key, value] of Object.entries(settings)) {
        upsert.run(key, JSON.stringify(value));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listAccounts(): Account[] {
    const rows = this.db
      .prepare("SELECT * FROM accounts ORDER BY priority ASC, created_at ASC, id ASC")
      .all() as SqlRow[];
    return rows.map(rowToAccount);
  }

  getAccount(id: string): Account | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as SqlRow | undefined;
    return row === undefined ? null : rowToAccount(row);
  }

  findAccountByAlias(alias: string): Account | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE alias = ?").get(alias) as SqlRow | undefined;
    return row === undefined ? null : rowToAccount(row);
  }

  findDuplicateAccount(email: string, planLabel: string | null): Account | null {
    const normalizedEmail = email.trim().toLowerCase();
    if (normalizedEmail.length === 0) {
      return null;
    }
    const normalizedPlan = (planLabel ?? "").trim().toLowerCase();
    const row = this.db
      .prepare("SELECT * FROM accounts WHERE LOWER(email) = ? AND LOWER(COALESCE(plan_label, '')) = ? LIMIT 1")
      .get(normalizedEmail, normalizedPlan) as SqlRow | undefined;
    return row === undefined ? null : rowToAccount(row);
  }

  findHostAccount(): Account | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE mode = 'host' ORDER BY priority ASC LIMIT 1").get() as
      | SqlRow
      | undefined;
    return row === undefined ? null : rowToAccount(row);
  }

  addAccount(input: CreateAccountInput): Account {
    const maxRow = this.db.prepare("SELECT COALESCE(MAX(priority), 0) AS max_priority FROM accounts").get() as SqlRow;
    const maxPriority = typeof maxRow.max_priority === "number" ? maxRow.max_priority : 0;
    const normalizedEmail = input.email ? input.email.trim().toLowerCase() : null;
    const normalizedPlan = input.planLabel ? input.planLabel.trim() : null;
    this.db
      .prepare(
        `INSERT INTO accounts (
          id, alias, email, plan_label, mode, home_path, proxy_url, priority, status, status_reason,
          cooldown_until, quota_json, created_at, updated_at, last_used_at, last_refresh_at, last_error, request_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, 0)`,
      )
      .run(
        input.id,
        input.alias,
        normalizedEmail,
        normalizedPlan,
        input.mode,
        input.homePath,
        input.proxyUrl,
        maxPriority + PRIORITY_STEP,
        input.status,
        input.statusReason,
        input.quota === null ? null : JSON.stringify(input.quota),
        input.createdAt,
        input.createdAt,
      );
    const created = this.getAccount(input.id);
    if (created === null) {
      throw new Error("Failed to read account after insert");
    }
    return created;
  }

  updateAccount(id: string, patch: AccountUpdate, nowIso: string = new Date().toISOString()): Account | null {
    const columns = accountUpdateColumns(patch, nowIso);
    if (patch.touchUpdatedAt !== false) {
      columns.push({ column: "updated_at", value: nowIso });
    }
    if (columns.length === 0) {
      return this.getAccount(id);
    }
    const assignments = columns.map((entry) => `${entry.column} = ?`).join(", ");
    const values = columns.map((entry) => entry.value);
    const result = this.db.prepare(`UPDATE accounts SET ${assignments} WHERE id = ?`).run(...values, id);
    return result.changes === 0 ? null : this.getAccount(id);
  }

  recordAccountCooldown(id: string, cooldownUntil: string, message: string, nowIso: string): void {
    this.updateAccount(id, { cooldownUntil, statusReason: message, lastError: message }, nowIso);
  }

  setAccountStatus(id: string, status: AccountStatus, message: string, nowIso: string): void {
    this.updateAccount(id, { status, statusReason: message, lastError: message }, nowIso);
  }

  /**
   * Persist a usage/login refresh atomically. Paused, disabled, and TOS-blocked rows keep
   * their status/status_reason/last_error while still receiving quota and last_refresh_at.
   */
  saveUsageRefresh(id: string, patch: UsageRefreshPatch, nowIso: string = new Date().toISOString()): Account | null {
    const hasEmail = typeof patch.email === "string" && patch.email.trim().length > 0 ? 1 : 0;
    const normalizedEmail = hasEmail === 1 ? (patch.email as string).trim().toLowerCase() : null;
    const hasQuota = patch.quota !== undefined ? 1 : 0;
    const quotaJson = patch.quota === undefined || patch.quota === null ? null : JSON.stringify(patch.quota);
    const nextStatus = patch.status ?? null;
    const nextError = patch.lastError === null ? null : redactAndTrim(patch.lastError, 1000);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare(
          `UPDATE accounts SET
            email = CASE WHEN ? = 1 THEN ? ELSE email END,
            quota_json = CASE WHEN ? = 1 THEN ? ELSE quota_json END,
            last_refresh_at = ?,
            status = CASE
              WHEN status IN ('paused', 'disabled', 'tos_error') THEN status
              WHEN ? IS NULL THEN status
              ELSE ?
            END,
            status_reason = CASE
              WHEN status IN ('paused', 'disabled', 'tos_error') THEN status_reason
              WHEN ? IS NULL AND status != 'ok' THEN status_reason
              ELSE ?
            END,
            last_error = CASE WHEN status IN ('paused', 'disabled', 'tos_error') THEN last_error ELSE ? END,
            updated_at = CASE WHEN status IN ('paused', 'disabled', 'tos_error') THEN updated_at ELSE ? END
          WHERE id = ?`,
        )
        .run(
          hasEmail, normalizedEmail,
          hasQuota, quotaJson, patch.lastRefreshAt,
          nextStatus, nextStatus, nextStatus, patch.statusReason,
          nextError,
          nowIso,
          id,
        );
      this.db.exec("COMMIT");
      return result.changes === 0 ? null : this.getAccount(id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  deleteAccount(id: string): boolean {
    const result = this.db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
    return result.changes > 0;
  }

  recordAccountUse(id: string, nowIso: string): Account | null {
    const result = this.db
      .prepare("UPDATE accounts SET last_used_at = ?, request_count = request_count + 1, updated_at = ? WHERE id = ?")
      .run(nowIso, nowIso, id);
    return result.changes === 0 ? null : this.getAccount(id);
  }

  /** Atomically replace account priorities. The id list must contain every account exactly once. */
  reorderAccounts(ids: readonly string[]): ReorderResult {
    const existing = this.listAccounts().map((account) => account.id);
    const uniqueIds = new Set(ids);
    if (uniqueIds.size !== ids.length || ids.length !== existing.length || existing.some((id) => !uniqueIds.has(id))) {
      return { ok: false, error: "ids must contain every account id exactly once." };
    }
    const update = this.db.prepare("UPDATE accounts SET priority = ?, updated_at = ? WHERE id = ?");
    const nowIso = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      ids.forEach((id, index) => {
        update.run((index + 1) * PRIORITY_STEP, nowIso, id);
      });
      this.db.exec("COMMIT");
      return { ok: true };
    } catch (error) {
      this.db.exec("ROLLBACK");
      const message = error instanceof Error ? error.message : "unknown database error";
      return { ok: false, error: message };
    }
  }

  addRequestLog(input: NewRequestLog): number {
    const result = this.db
      .prepare(
        `INSERT INTO request_logs (
          request_id, timestamp, interface, model, bucket, account_id, account_alias, status, http_status,
          latency_ms, prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, cache_reused,
          failover_attempts, attempt_errors, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.requestId,
        input.timestamp,
        input.interface,
        input.model,
        input.bucket,
        input.accountId,
        input.accountAlias,
        input.status,
        input.httpStatus,
        input.latencyMs,
        input.promptTokens,
        input.completionTokens,
        input.totalTokens,
        Math.max(0, Math.trunc(input.cacheReadTokens ?? 0)),
        input.cacheReused === true ? 1 : 0,
        input.failoverAttempts,
        JSON.stringify(input.attemptErrors),
        input.error === null ? null : redactAndTrim(input.error, 1000),
      );
    this.enforceLogRetention();
    return Number(result.lastInsertRowid);
  }

  private enforceLogRetention(): void {
    const countRow = this.db.prepare("SELECT COUNT(*) AS count FROM request_logs").get() as SqlRow;
    const count = typeof countRow.count === "number" ? countRow.count : 0;
    if (count <= this.maxLogRows) {
      return;
    }
    this.db
      .prepare("DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs ORDER BY id ASC LIMIT ?)")
      .run(count - this.maxLogRows);
  }

  listRequestLogs(options: LogQueryOptions = {}): RequestLog[] {
    const requestedLimit = options.limit ?? DEFAULT_LOG_LIMIT;
    const limit = Math.min(MAX_LOG_LIMIT, Math.max(1, Math.floor(Number.isFinite(requestedLimit) ? requestedLimit : DEFAULT_LOG_LIMIT)));
    const conditions: string[] = [];
    const values: SQLInputValue[] = [];
    if (options.accountId !== undefined && options.accountId !== null && options.accountId.length > 0) {
      conditions.push("account_id = ?");
      values.push(options.accountId);
    }
    if (options.status !== undefined && options.status !== null && options.status.length > 0) {
      conditions.push("status = ?");
      values.push(options.status);
    }
    if (options.interfaceName !== undefined && options.interfaceName !== null && options.interfaceName.length > 0) {
      conditions.push("interface = ?");
      values.push(options.interfaceName);
    }
    const whereClause = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
    const rows = this.db
      .prepare(`SELECT * FROM request_logs ${whereClause} ORDER BY id DESC LIMIT ?`)
      .all(...values, limit) as SqlRow[];
    return rows.map(rowToRequestLog);
  }

  listRequestLogsSince(sinceIso: string, limit: number = MAX_LOG_ROWS): RequestLog[] {
    const safeLimit = Math.min(MAX_LOG_ROWS, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : MAX_LOG_ROWS)));
    const rows = this.db
      .prepare("SELECT * FROM request_logs WHERE timestamp >= ? ORDER BY id DESC LIMIT ?")
      .all(sinceIso, safeLimit) as SqlRow[];
    return rows.map(rowToRequestLog);
  }

  getLogTotalsSince(sinceIso: string): LogTotals {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS requests,
          COALESCE(SUM(CASE WHEN status IN ('error', 'rate_limited') THEN 1 ELSE 0 END), 0) AS failures,
          COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
          COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_reused), 0) AS sticky_reuse_count
        FROM request_logs
        WHERE timestamp >= ? AND interface = 'openai'`,
      )
      .get(sinceIso) as SqlRow;
    const asNumber = (value: unknown): number => (typeof value === "number" ? value : 0);
    const requests = asNumber(row.requests);
    const stickyReuseCount = asNumber(row.sticky_reuse_count);
    return {
      requests,
      failures: asNumber(row.failures),
      promptTokens: asNumber(row.prompt_tokens),
      completionTokens: asNumber(row.completion_tokens),
      totalTokens: asNumber(row.total_tokens),
      stickyReuseCount,
      totalCacheReadTokens: asNumber(row.cache_read_tokens),
      cacheHitRatePct: requests > 0 ? Number(((stickyReuseCount / requests) * 100).toFixed(2)) : 0,
    };
  }
}
