import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { redactedErrorMessage } from "../core/redact.js";

export type ProxyLookupResult =
  | { readonly ok: true; readonly proxyUrl: string | null }
  | { readonly ok: false; readonly error: string };

/** Read the raw proxyUrl directly from the local 0600 state database without failing open. */
export function lookupAccountProxyUrl(dbPath: string, accountId: string): ProxyLookupResult {
  if (!existsSync(dbPath)) {
    return { ok: false, error: "Proxy lookup failed: state database not found." };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT proxy_url FROM accounts WHERE id = ?").get(accountId) as
      | { proxy_url?: unknown }
      | undefined;
    if (row === undefined) {
      return { ok: false, error: "Proxy lookup failed: account not found in state database." };
    }
    if (row.proxy_url === null || row.proxy_url === undefined || row.proxy_url === "") {
      return { ok: true, proxyUrl: null };
    }
    if (typeof row.proxy_url !== "string") {
      return { ok: false, error: "Proxy lookup failed: invalid proxy_url column value." };
    }
    return { ok: true, proxyUrl: row.proxy_url };
  } catch (error) {
    return { ok: false, error: `Proxy lookup failed: ${redactedErrorMessage(error, 200)}` };
  } finally {
    db?.close();
  }
}

/** Compatibility wrapper returning the raw proxyUrl or null on error. */
export function readAccountProxyUrl(dbPath: string, accountId: string): string | null {
  const result = lookupAccountProxyUrl(dbPath, accountId);
  return result.ok ? result.proxyUrl : null;
}
