import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve as resolvePath } from "node:path";
import { removeIsolatedHome } from "../cli/isolated-home.js";
import { redactedErrorMessage } from "../core/redact.js";
import { validateAlias, validateProxyUrl } from "../core/settings.js";
import type { Account, AccountStatus, RefreshResult } from "../core/types.js";
import type { GatewayContext } from "./context.js";
import {
  decodePathSegment,
  isRecord,
  readJsonBody,
  sendError,
  sendJson,
  sendMethodNotAllowed,
} from "./http-util.js";
import { decorateAccount, decorateAll } from "./api-views.js";

const GET_ONLY = ["GET"] as const;
const POST_ONLY = ["POST"] as const;
const MAX_REORDER_IDS = 500;
const MANUAL_STATUSES: ReadonlySet<string> = new Set(["ok", "paused", "disabled"]);
const ACCOUNT_METHODS = ["GET", "PATCH", "PUT", "DELETE"] as const;

interface MutableAccountUpdate {
  alias?: string;
  proxyUrl?: string | null;
  status?: AccountStatus;
  statusReason?: string | null;
  cooldownUntil?: string | null;
  lastError?: string | null;
}

export function handleAccountsList(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, GET_ONLY);
    return;
  }
  sendJson(res, 200, { ok: true, accounts: decorateAll(ctx) });
}

function nextFreeAlias(ctx: GatewayContext, base: string): string {
  if (ctx.store.findAccountByAlias(base) === null) {
    return base;
  }
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (ctx.store.findAccountByAlias(candidate) === null) {
      return candidate;
    }
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
}

export async function handleImportHost(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, POST_ONLY);
    return;
  }
  const existing = ctx.store.findHostAccount();
  if (existing !== null) {
    sendJson(res, 200, { ok: true, account: decorateAccount(ctx, existing), alreadyImported: true, warning: null });
    return;
  }
  const nowIso = new Date(ctx.clock()).toISOString();
  try {
    const created = ctx.store.addAccount({
      id: randomUUID(),
      alias: nextFreeAlias(ctx, "host"),
      mode: "host",
      homePath: ctx.config.hostHome,
      proxyUrl: null,
      status: "ok",
      statusReason: null,
      quota: null,
      createdAt: nowIso,
    });
    const refreshed = await ctx.refresher.refreshAccount(created.id);
    const account = refreshed.account ?? created;
    sendJson(res, 201, {
      ok: true,
      account: decorateAccount(ctx, account),
      alreadyImported: false,
      warning: refreshed.ok ? null : refreshed.error,
    });
  } catch (error) {
    sendError(res, 500, `Could not import host account: ${redactedErrorMessage(error, 200)}`, "import_failed");
  }
}

export async function handleReorder(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "PUT" && req.method !== "POST") {
    sendMethodNotAllowed(res, ["PUT", "POST"]);
    return;
  }
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendError(res, body.status, body.error, "invalid_body");
    return;
  }
  const ids = isRecord(body.value) ? body.value.ids : undefined;
  if (!Array.isArray(ids) || ids.length > MAX_REORDER_IDS || !ids.every((id): id is string => typeof id === "string")) {
    sendError(res, 400, "ids must be an array of account id strings.", "invalid_ids");
    return;
  }
  const result = ctx.store.reorderAccounts(ids);
  if (!result.ok) {
    sendError(res, 400, result.error, "invalid_reorder");
    return;
  }
  sendJson(res, 200, { ok: true, accounts: decorateAll(ctx) });
}

async function handleAccountPatch(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  account: Account,
): Promise<void> {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendError(res, body.status, body.error, "invalid_body");
    return;
  }
  if (!isRecord(body.value)) {
    sendError(res, 400, "Request body must be a JSON object.", "invalid_body");
    return;
  }
  const update: MutableAccountUpdate = {};
  if ("alias" in body.value) {
    const alias = validateAlias(body.value.alias);
    if (!alias.ok) {
      sendError(res, 400, alias.error, "invalid_alias");
      return;
    }
    const conflict = ctx.store.findAccountByAlias(alias.value);
    if (conflict !== null && conflict.id !== account.id) {
      sendError(res, 409, `Account alias "${alias.value}" already exists.`, "alias_taken");
      return;
    }
    update.alias = alias.value;
  }
  if ("proxyUrl" in body.value) {
    const proxy = validateProxyUrl(body.value.proxyUrl);
    if (!proxy.ok) {
      sendError(res, 400, proxy.error, "invalid_proxy");
      return;
    }
    update.proxyUrl = proxy.value;
  }
  if ("status" in body.value) {
    if (typeof body.value.status !== "string" || !MANUAL_STATUSES.has(body.value.status)) {
      sendError(res, 400, "status can only be set to ok, paused, or disabled.", "invalid_status");
      return;
    }
    const status = body.value.status as AccountStatus;
    update.status = status;
    if (status === "ok") {
      update.cooldownUntil = null;
      update.statusReason = null;
      update.lastError = null;
    } else {
      update.statusReason = status === "paused" ? "Paused by user." : "Disabled by user.";
    }
  }
  if (Object.keys(update).length === 0) {
    sendError(res, 400, "No supported fields were provided.", "invalid_patch");
    return;
  }
  try {
    const updated = ctx.store.updateAccount(account.id, update);
    if (updated === null) {
      sendError(res, 404, "Account not found.", "not_found");
      return;
    }
    if (update.status !== undefined && update.status !== "ok") {
      ctx.sessions.invalidateAccount(account.id);
      void ctx.warm.stopAccount(account.id);
    }
    sendJson(res, 200, { ok: true, account: decorateAccount(ctx, updated) });
  } catch (error) {
    sendError(res, 409, `Could not update account: ${redactedErrorMessage(error, 200)}`, "update_failed");
  }
}

function sameResolvedPath(left: string, right: string): boolean {
  if (resolvePath(left) === resolvePath(right)) {
    return true;
  }
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

async function handleAccountDelete(ctx: GatewayContext, res: ServerResponse, account: Account): Promise<void> {
  const hostHome = ctx.config.hostHome;
  const isHostHome = account.mode === "host" || sameResolvedPath(account.homePath, hostHome);
  if (isHostHome) {
    await ctx.warm.stopAccount(account.id);
    ctx.sessions.invalidateAccount(account.id);
    ctx.store.deleteAccount(account.id);
    sendJson(res, 200, { ok: true, deleted: true, removedHome: false, preservedHostHome: true });
    return;
  }
  const sharedWithOther = ctx.store
    .listAccounts()
    .some((other) => other.id !== account.id && sameResolvedPath(other.homePath, account.homePath));
  if (sharedWithOther) {
    sendJson(res, 409, {
      ok: false,
      error: "Refusing to delete an account directory that is also referenced by another account.",
      code: "unsafe_home",
    });
    return;
  }
  // Stop the isolated warm server and drop sticky sessions BEFORE deleting the home directory.
  await ctx.warm.stopAccount(account.id);
  ctx.sessions.invalidateAccount(account.id);
  const removal = await removeIsolatedHome(account.homePath, {
    accountsRoot: ctx.config.accountsRoot,
    hostHome,
  });
  if (!removal.ok) {
    sendJson(res, 409, {
      ok: false,
      error: `Refusing to delete account directory: ${removal.error}`,
      code: "unsafe_home",
    });
    return;
  }
  const deleted = ctx.store.deleteAccount(account.id);
  sendJson(res, 200, { ok: true, deleted, removedHome: removal.removed, preservedHostHome: false });
}

export async function handleAccountItem(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  rawId: string,
): Promise<void> {
  const id = decodePathSegment(rawId);
  if (id === null) {
    sendError(res, 400, "Invalid account id.", "invalid_account");
    return;
  }
  const account = ctx.store.getAccount(id);
  if (account === null) {
    sendError(res, 404, "Account not found.", "not_found");
    return;
  }
  switch (req.method) {
    case "GET": {
      sendJson(res, 200, { ok: true, account: decorateAccount(ctx, account) });
      return;
    }
    case "PATCH":
    case "PUT": {
      await handleAccountPatch(ctx, req, res, account);
      return;
    }
    case "DELETE": {
      await handleAccountDelete(ctx, res, account);
      return;
    }
    default: {
      sendMethodNotAllowed(res, ACCOUNT_METHODS);
    }
  }
}

function decorateRefreshResult(ctx: GatewayContext, result: RefreshResult): Record<string, unknown> {
  return {
    accountId: result.accountId,
    ok: result.ok,
    account: result.account === null ? null : decorateAccount(ctx, result.account),
    error: result.error,
  };
}

export async function handleRefreshOne(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  accountId: string,
): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, POST_ONLY);
    return;
  }
  if (ctx.store.getAccount(accountId) === null) {
    sendError(res, 404, "Account not found.", "not_found");
    return;
  }
  const result = await ctx.refresher.refreshAccount(accountId);
  sendJson(res, 200, decorateRefreshResult(ctx, result));
}

export async function handleRefreshAll(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, POST_ONLY);
    return;
  }
  const result = await ctx.refresher.refreshAll();
  sendJson(res, 200, {
    ok: result.ok,
    results: result.results.map((entry) => decorateRefreshResult(ctx, entry)),
    accounts: decorateAll(ctx),
  });
}
