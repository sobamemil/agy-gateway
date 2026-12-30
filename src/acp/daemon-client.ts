import { homedir } from "node:os";
import { join } from "node:path";
import { maskProxyUrl, redactedErrorMessage } from "../core/redact.js";
import { validateProxyUrl } from "../core/settings.js";
import { DEFAULT_PORT, type AgyErrorKind, type RoutingBucket } from "../core/types.js";
import { isLoopbackHost } from "../server/bind.js";
import { acpSelectionFromPayload, type AcpSelection } from "./selection.js";

const SELECT_TIMEOUT_MS = 2000;
const EVENT_TIMEOUT_MS = 1500;
const DEFAULT_GATEWAY_PORT = String(DEFAULT_PORT);

export interface AcpEventArgs {
  readonly event: "session_start" | "turn_start" | "turn_end" | "session_end" | "session_release" | "exit_status" | "account_error";
  readonly errorKind?: AgyErrorKind;
  readonly error?: string;
  readonly model?: string;
  readonly failoverAttempts?: number;
  readonly releaseSession?: boolean;
  readonly sessionId: string;
  readonly accountId: string;
  readonly bucket: RoutingBucket;
  readonly exitCode?: number | null;
  readonly durationMs?: number;
  readonly pid?: number;
}

export type AuthTokenResult =
  | { readonly ok: true; readonly token: string | null }
  | { readonly ok: false; readonly error: string };

export type GatewayUrlResult =
  | { readonly ok: true; readonly baseUrl: string; readonly loopback: boolean }
  | { readonly ok: false; readonly error: string };

export type ProxyLoadResult =
  | { readonly ok: true; readonly proxyUrl: string | null }
  | { readonly ok: false; readonly error: string };

export function resolveAuthToken(env: NodeJS.ProcessEnv = process.env): AuthTokenResult {
  const raw = env.AGY_GATEWAY_AUTH_TOKEN;
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, token: null };
  }
  const trimmed = raw.trim();
  if (/[\r\n\0\s]/u.test(trimmed)) {
    return { ok: false, error: "AGY_GATEWAY_AUTH_TOKEN must not contain whitespace or control characters." };
  }
  return { ok: true, token: trimmed };
}

export function resolveGatewayBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AGY_GATEWAY_URL?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit.replace(/\/+$/u, "");
  }
  const port = env.AGY_GATEWAY_PORT?.trim();
  const effectivePort = port !== undefined && /^[0-9]+$/u.test(port) ? port : DEFAULT_GATEWAY_PORT;
  return `http://127.0.0.1:${effectivePort}`;
}

export function validateGatewayUrl(rawBaseUrl: string, authToken: string | null): GatewayUrlResult {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    return { ok: false, error: "AGY_GATEWAY_URL is not a valid URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "AGY_GATEWAY_URL must use http or https." };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0) {
    return { ok: false, error: "AGY_GATEWAY_URL must not contain credentials, query parameters, or fragments." };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (authToken !== null && !loopback && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "Refusing to send AGY_GATEWAY_AUTH_TOKEN over plaintext HTTP to a non-loopback host. Use HTTPS.",
    };
  }
  return { ok: true, baseUrl: rawBaseUrl, loopback };
}

function buildDaemonHeaders(authToken: string | null, extra: Readonly<Record<string, string>>): Record<string, string> {
  return authToken === null ? { ...extra } : { ...extra, authorization: `Bearer ${authToken}` };
}

export function resolveDbPath(env: NodeJS.ProcessEnv = process.env, hostHome: string = homedir()): string {
  const explicit = env.AGY_GATEWAY_DB_PATH?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  const gatewayHome = env.AGY_GATEWAY_HOME?.trim();
  if (gatewayHome !== undefined && gatewayHome.length > 0) {
    return join(gatewayHome, "state.db");
  }
  return join(hostHome, ".agy-gateway", "state.db");
}

export async function fetchAccounts(baseUrl: string, token: string | null): Promise<unknown> {
  const response = await fetch(baseUrl + "/api/accounts", {
    headers: buildDaemonHeaders(token, { accept: "application/json" }),
    redirect: "manual",
    signal: AbortSignal.timeout(SELECT_TIMEOUT_MS),
  }).catch(() => {
    throw new Error("Gateway daemon unreachable. Check AGY_GATEWAY_URL and start the daemon.");
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Gateway daemon returned HTTP ${response.status} for /api/accounts.`);
  }
  return response.json().catch(() => {
    throw new Error("Invalid gateway daemon accounts response.");
  });
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

export interface AcpSelectionOptions {
  readonly resumeSessionId?: string;
  readonly currentAccountId?: string;
}

function selectionFailure(reason: string, detail: string): AcpSelection {
  return { ok: false, reason, retryAfterMs: null, detail };
}

async function parseDaemonSelectionResponse(
  response: Response,
  expectedSessionId: string,
  allowAlreadySelected = false,
): Promise<AcpSelection> {
  if (isRedirectStatus(response.status)) {
    return selectionFailure(
      "redirect_blocked",
      `Gateway daemon returned redirect HTTP ${response.status}; refusing to follow.`,
    );
  }
  if (response.status === 401 || response.status === 403) {
    return selectionFailure(
      "unauthorized",
      `Gateway daemon rejected authentication (HTTP ${response.status}). Check AGY_GATEWAY_AUTH_TOKEN.`,
    );
  }
  if (!response.ok) {
    return selectionFailure("daemon_error", `Gateway daemon router returned HTTP ${response.status}.`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return selectionFailure("invalid_response", "Gateway daemon returned invalid JSON during account selection.");
  }
  const selection = acpSelectionFromPayload(payload);
  if (selection === null) {
    return selectionFailure("invalid_response", "Gateway daemon returned an invalid selection payload.");
  }
  if (selection.ok) {
    if (allowAlreadySelected && selection.alreadySelected === true) {
      return selection;
    }
    if (selection.reserved !== true || !selection.sessionId) {
      return selectionFailure("reservation_missing", "Gateway daemon did not confirm an atomic ACP reservation.");
    }
    if (selection.sessionId !== expectedSessionId) {
      return selectionFailure(
        "reservation_mismatch",
        "Gateway daemon returned a reservation for a different ACP session id.",
      );
    }
  }
  return selection;
}

/**
 * Select and atomically reserve an account through the gateway daemon.
 * Always fails closed when the daemon is unreachable or returns any error,
 * redirect, timeout, auth failure, invalid payload, or unconfirmed reservation.
 */
export async function resolveAcpSelection(
  target: { readonly baseUrl: string; readonly loopback: boolean },
  bucket: RoutingBucket,
  sessionId: string,
  authToken: string | null,
  excludeAccountIds?: readonly string[],
  model?: string,
  extra?: AcpSelectionOptions,
): Promise<AcpSelection> {
  const allowAlreadySelected = Boolean(extra?.resumeSessionId && extra?.currentAccountId);
  try {
    const response = await fetch(`${target.baseUrl}/api/router/select`, {
      method: "POST",
      headers: buildDaemonHeaders(authToken, {
        accept: "application/json",
        "content-type": "application/json",
      }),
      body: JSON.stringify({
        interface: "acp",
        bucket,
        sessionId,
        pid: process.pid,
        reserve: true,
        softConcurrency: true,
        excludeAccountIds,
        model,
        ...(extra?.resumeSessionId ? { resumeSessionId: extra.resumeSessionId } : {}),
        ...(extra?.currentAccountId ? { currentAccountId: extra.currentAccountId } : {}),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(SELECT_TIMEOUT_MS),
    });
    return await parseDaemonSelectionResponse(response, sessionId, allowAlreadySelected);
  } catch (error) {
    return selectionFailure(
      "daemon_unreachable",
      `Gateway daemon selection failed: ${redactedErrorMessage(error, 300)}`,
    );
  }
}

export async function postAcpEvent(baseUrl: string, event: AcpEventArgs, authToken: string | null): Promise<boolean> {
  const signal = AbortSignal.timeout(EVENT_TIMEOUT_MS);
  async function send(name: AcpEventArgs["event"]): Promise<Response> {
    const response = await fetch(`${baseUrl}/api/events/acp`, {
      method: "POST",
      headers: buildDaemonHeaders(authToken, { "content-type": "application/json" }),
      body: JSON.stringify({ ...event, event: name, interface: "acp" }),
      redirect: "manual",
      signal,
    });
    await response.body?.cancel();
    return response;
  }
  try {
    const response = await send(event.event);
    if (event.event !== "turn_start" || response.status !== 409) {
      return response.ok;
    }
    // An idle session can outlive daemon state. Reuse the same binding within the original timeout.
    // The daemon rejects both completed IDs and IDs bound to a different account.
    return (await send("session_start")).ok && (await send("turn_start")).ok;
  } catch {
    return false;
  }
}

/**
 * Load the raw proxy URL from SQLite whenever the selected account advertises a proxy.
 * Any missing DB, missing row, invalid/redacted URL, mismatch, or import error fails closed.
 */
export async function loadRawProxyUrl(
  dbPath: string,
  accountId: string,
  advertisedProxyUrl: string | null,
  hasProxyAuth: boolean = false,
): Promise<ProxyLoadResult> {
  if (!hasProxyAuth && (advertisedProxyUrl === null || advertisedProxyUrl.length === 0)) {
    return { ok: true, proxyUrl: null };
  }
  if (hasProxyAuth && (advertisedProxyUrl === null || advertisedProxyUrl.length === 0)) {
    return { ok: false, error: "Proxy lookup failed: authenticated proxy metadata missing from selection." };
  }
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...args: unknown[]): void => {
    const message = typeof warning === "string" ? warning : warning.message;
    if (message.includes("SQLite is an experimental feature")) {
      return;
    }
    (originalEmitWarning as (...rest: unknown[]) => void).call(process, warning, ...args);
  }) as typeof process.emitWarning;
  try {
    const lookup = await import("./proxy-lookup.js");
    const result = lookup.lookupAccountProxyUrl(dbPath, accountId);
    if (!result.ok) {
      return result;
    }
    if (result.proxyUrl === null || result.proxyUrl.length === 0) {
      return { ok: false, error: "Proxy lookup failed: configured proxy URL is missing in state database." };
    }
    if (result.proxyUrl.includes("[REDACTED]")) {
      return { ok: false, error: "Proxy lookup failed: stored proxy URL is redacted." };
    }
    const validated = validateProxyUrl(result.proxyUrl);
    if (!validated.ok) {
      return { ok: false, error: `Proxy lookup failed: ${validated.error}` };
    }
    if (maskProxyUrl(result.proxyUrl) !== maskProxyUrl(advertisedProxyUrl)) {
      return { ok: false, error: "Proxy lookup failed: state database proxy does not match selected account." };
    }
    return { ok: true, proxyUrl: result.proxyUrl };
  } catch (error) {
    return { ok: false, error: `Proxy lookup failed: ${redactedErrorMessage(error, 200)}` };
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}
