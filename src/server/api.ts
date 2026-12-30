import type { IncomingMessage, ServerResponse } from "node:http";
import { computeAnalyticsReport, parseAnalyticsRange, rangeWindowConfig } from "../core/analytics.js";
import { redactedErrorMessage } from "../core/redact.js";
import { validateSettingsPatch } from "../core/settings.js";
import { APP_NAME, APP_VERSION } from "../core/types.js";
import {
  handleAccountItem,
  handleAccountsList,
  handleImportHost,
  handleRefreshAll,
  handleRefreshOne,
  handleReorder,
} from "./api-accounts.js";
import { handleAcpEvent, handleRouterSelect } from "./api-routing.js";
import { buildOverview, decorateAccount } from "./api-views.js";
import type { GatewayContext } from "./context.js";
import {
  decodePathSegment,
  isRecord,
  parseLimit,
  readJsonBody,
  sendError,
  sendJson,
  sendMethodNotAllowed,
} from "./http-util.js";

const ACCOUNT_ITEM_PATTERN = /^\/api\/accounts\/([^/]+)$/;
const REFRESH_PATTERN = /^\/api\/accounts\/([^/]+)\/refresh$/;
const LOGIN_ACTION_PATTERN = /^\/api\/accounts\/login\/([^/]+)\/(code|plan|cancel)$/;
const GET_ONLY = ["GET"] as const;
const POST_ONLY = ["POST"] as const;
const DEFAULT_LOG_LIMIT = 100;
const MAX_API_LOG_LIMIT = 500;

function handleHealth(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, GET_ONLY);
    return;
  }
  sendJson(res, 200, {
    ok: true,
    status: "ok",
    name: APP_NAME,
    version: APP_VERSION,
    uptimeMs: Math.max(0, ctx.clock() - ctx.config.startedAtMs),
  });
}

async function handleOverview(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, GET_ONLY);
    return;
  }
  sendJson(res, 200, buildOverview(ctx));
}

async function handleLoginStart(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, POST_ONLY);
    return;
  }
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendError(res, body.status, body.error, "invalid_body");
    return;
  }
  if (!isRecord(body.value)) {
    sendError(res, 400, "Request body must be a JSON object.", "invalid_body");
    return;
  }
  const started = await ctx.logins.start(body.value.alias, body.value.proxyUrl);
  if (!started.ok) {
    sendJson(res, started.status, { ok: false, error: started.error, code: started.code });
    return;
  }
  sendJson(res, 201, {
    ok: true,
    sessionId: started.sessionId,
    alias: started.alias,
    loginUrl: started.loginUrl,
    expiresAt: started.expiresAt,
  });
}

function loginFailureStatus(code: string): number {
  switch (code) {
    case "invalid_code":
    case "invalid_plan":
    case "login_failed": {
      return 400;
    }
    case "alias_taken":
    case "duplicate_account": {
      return 409;
    }
    case "cancelled":
    case "expired": {
      return 410;
    }
    case "not_signed_in": {
      return 502;
    }
    default: {
      return 500;
    }
  }
}

async function handleLoginAction(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  sessionIdSegment: string,
  action: string,
): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, POST_ONLY);
    return;
  }
  const sessionId = decodePathSegment(sessionIdSegment);
  if (sessionId === null) {
    sendError(res, 400, "Invalid login session id.", "invalid_session");
    return;
  }
  if (action === "cancel") {
    const cancelled = await ctx.logins.cancel(sessionId);
    sendJson(res, 200, { ok: true, cancelled });
    return;
  }
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendError(res, body.status, body.error, "invalid_body");
    return;
  }
  const result =
    action === "plan"
      ? await ctx.logins.submitPlan(sessionId, isRecord(body.value) ? body.value.planIndex : undefined)
      : await ctx.logins.submitCode(sessionId, isRecord(body.value) ? body.value.code : undefined);
  if (!result.ok) {
    sendJson(res, loginFailureStatus(result.code), { ok: false, error: result.error, code: result.code });
    return;
  }
  if ("status" in result) {
    sendJson(res, 200, {
      ok: true,
      status: result.status,
      sessionId: result.sessionId,
      alias: result.alias,
      planPrompt: result.planPrompt,
      expiresAt: result.expiresAt,
    });
    return;
  }
  const latest = ctx.store.getAccount(result.account.id) ?? result.account;
  sendJson(res, 200, {
    ok: true,
    account: decorateAccount(ctx, latest),
    usageWarning: result.usageWarning,
  });
}

function handleLogs(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse, url: URL): void {
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, GET_ONLY);
    return;
  }
  const limit = parseLimit(url.searchParams.get("limit"), DEFAULT_LOG_LIMIT, MAX_API_LOG_LIMIT);
  const logs = ctx.store.listRequestLogs({
    limit,
    accountId: url.searchParams.get("accountId"),
    status: url.searchParams.get("status"),
    interfaceName: url.searchParams.get("interface"),
  });
  sendJson(res, 200, { ok: true, logs, count: logs.length });
}

function handleAnalytics(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse, url: URL): void {
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, GET_ONLY);
    return;
  }
  const range = parseAnalyticsRange(url.searchParams.get("range"));
  if (range === null) {
    sendError(res, 400, "Invalid range parameter. Use 24h, 7d, or 30d.", "invalid_range");
    return;
  }
  const nowMs = ctx.clock();
  const { startMs } = rangeWindowConfig(range, nowMs);
  const logs = ctx.store.listRequestLogsSince(new Date(startMs).toISOString());
  const accounts = ctx.store.listAccounts();
  sendJson(res, 200, { ok: true, ...computeAnalyticsReport(logs, accounts, range, nowMs) });
}

async function handleSettings(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === "GET") {
    sendJson(res, 200, { ok: true, settings: ctx.store.getSettings() });
    return;
  }
  if (req.method !== "PATCH" && req.method !== "PUT") {
    sendMethodNotAllowed(res, ["GET", "PATCH", "PUT"]);
    return;
  }
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendError(res, body.status, body.error, "invalid_body");
    return;
  }
  const validated = validateSettingsPatch(ctx.store.getSettings(), body.value);
  if (!validated.ok) {
    sendError(res, 400, validated.error, "invalid_settings");
    return;
  }
  try {
    ctx.store.saveSettings(validated.value);
  } catch (error) {
    sendError(res, 500, `Could not save settings: ${redactedErrorMessage(error, 200)}`, "storage_error");
    return;
  }
  ctx.poller.reschedule();
  sendJson(res, 200, { ok: true, settings: validated.value });
}

async function routeExactApi(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  switch (url.pathname) {
    case "/api/overview": {
      await handleOverview(ctx, req, res);
      return true;
    }
    case "/api/accounts": {
      handleAccountsList(ctx, req, res);
      return true;
    }
    case "/api/accounts/import-host": {
      await handleImportHost(ctx, req, res);
      return true;
    }
    case "/api/accounts/login/start": {
      await handleLoginStart(ctx, req, res);
      return true;
    }
    case "/api/accounts/reorder": {
      await handleReorder(ctx, req, res);
      return true;
    }
    case "/api/accounts/refresh-all": {
      await handleRefreshAll(ctx, req, res);
      return true;
    }
    case "/api/logs": {
      handleLogs(ctx, req, res, url);
      return true;
    }
    case "/api/analytics": {
      handleAnalytics(ctx, req, res, url);
      return true;
    }
    case "/api/settings": {
      await handleSettings(ctx, req, res);
      return true;
    }
    case "/api/router/select": {
      await handleRouterSelect(ctx, req, res, url);
      return true;
    }
    case "/api/events/acp": {
      await handleAcpEvent(ctx, req, res);
      return true;
    }
    default: {
      return false;
    }
  }
}

async function routeDynamicApi(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  const loginMatch = LOGIN_ACTION_PATTERN.exec(pathname);
  if (loginMatch !== null) {
    await handleLoginAction(ctx, req, res, loginMatch[1], loginMatch[2]);
    return;
  }
  const refreshMatch = REFRESH_PATTERN.exec(pathname);
  if (refreshMatch !== null) {
    const accountId = decodePathSegment(refreshMatch[1]);
    if (accountId === null) {
      sendError(res, 400, "Invalid account id.", "invalid_account");
      return;
    }
    await handleRefreshOne(ctx, req, res, accountId);
    return;
  }
  const accountMatch = ACCOUNT_ITEM_PATTERN.exec(pathname);
  if (accountMatch !== null) {
    await handleAccountItem(ctx, req, res, accountMatch[1]);
    return;
  }
  sendError(res, 404, "API endpoint not found.", "not_found");
}

/**
 * REST management API router. Returns true when the request was handled.
 * All unexpected failures are converted to redacted responses.
 */
export async function handleApiRequest(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  if (url.pathname === "/health") {
    handleHealth(ctx, req, res);
    return true;
  }
  if (!url.pathname.startsWith("/api/")) {
    return false;
  }
  try {
    if (await routeExactApi(ctx, req, res, url)) {
      return true;
    }
    await routeDynamicApi(ctx, req, res, url.pathname);
  } catch (error) {
    console.error("[agy-gateway] API request failed:", redactedErrorMessage(error, 300));
    if (!res.headersSent) {
      sendError(res, 500, "Internal server error.", "internal_error");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
  return true;
}
