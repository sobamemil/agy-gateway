import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { AgyRunner } from "../cli/agy-runner.js";
import { WarmServerManager } from "../cli/warm-server.js";
import { redactedErrorMessage } from "../core/redact.js";
import { DEFAULT_PORT, LOOPBACK_HOST } from "../core/types.js";
import { GatewayStore } from "../store/db.js";
import { hostHeaderName, isLoopbackHost, validateBindHost } from "./bind.js";
import { ConcurrencyTracker } from "./concurrency.js";
import type { GatewayConfig, GatewayContext } from "./context.js";
import { hasValidBearerToken, sendError, sendJson } from "./http-util.js";
import { LoginManager } from "./login-manager.js";
import { handleOpenAiRequest } from "./openai-routes.js";
import { UsagePoller } from "./poller.js";
import { AccountRefresher } from "./refresher.js";
import { SessionBridge } from "./session-bridge.js";
import { serveStaticAsset } from "./static.js";
import { handleApiRequest } from "./api.js";

const GATEWAY_DIRECTORY_MODE = 0o700;
const FORCE_CLOSE_GRACE_MS = 1500;

export interface GatewayOptions {
  readonly port?: number;
  readonly host?: string;
  readonly allowNonLoopback?: boolean;
  readonly authToken?: string;
  readonly gatewayHome?: string;
  readonly accountsRoot?: string;
  readonly hostHome?: string;
  readonly dbPath?: string;
  readonly webDir?: string;
  readonly agyBin?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly printTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly watchdogTickMs?: number;
  readonly loginUrlWaitMs?: number;
  readonly loginTotalTimeoutMs?: number;
  readonly startPoller?: boolean;
  readonly clock?: () => number;
}

export interface Gateway {
  readonly server: Server;
  readonly context: GatewayContext;
  listen(): Promise<AddressInfo>;
  close(): Promise<void>;
}

function defaultWebDirectory(): string {
  return fileURLToPath(new URL("../../web/", import.meta.url));
}

function ensurePrivateDirectory(directory: string): void {
  if (!existsSync(directory)) {
    mkdirSync(directory, { recursive: true, mode: GATEWAY_DIRECTORY_MODE });
  }
  chmodSync(directory, GATEWAY_DIRECTORY_MODE);
}

function buildConfig(options: GatewayOptions): GatewayConfig {
  const hostHome = options.hostHome ?? homedir();
  const gatewayHome = options.gatewayHome ?? join(hostHome, ".agy-gateway");
  const host = options.host ?? LOOPBACK_HOST;
  const allowNonLoopback = options.allowNonLoopback === true;
  const authToken =
    typeof options.authToken === "string" && options.authToken.trim().length > 0 ? options.authToken.trim() : null;
  const bind = validateBindHost(host, allowNonLoopback, authToken);
  if (!bind.ok) {
    throw new Error(bind.error);
  }
  return {
    host: bind.host,
    port: options.port ?? DEFAULT_PORT,
    allowNonLoopback,
    authToken,
    gatewayHome,
    accountsRoot: options.accountsRoot ?? join(gatewayHome, "accounts"),
    hostHome,
    webDir: options.webDir ?? defaultWebDirectory(),
    dbPath: options.dbPath ?? join(gatewayHome, "state.db"),
    startedAtMs: (options.clock ?? Date.now)(),
  };
}

function buildContext(options: GatewayOptions, config: GatewayConfig): GatewayContext {
  ensurePrivateDirectory(config.gatewayHome);
  ensurePrivateDirectory(config.accountsRoot);
  const clock = options.clock ?? Date.now;
  const store = new GatewayStore({ dbPath: config.dbPath });
  const runner = new AgyRunner({
    binary: options.agyBin,
    hostHome: config.hostHome,
    accountsRoot: config.accountsRoot,
    sandboxCwd: join(config.gatewayHome, "sandbox-cwd"),
    printTimeoutMs: options.printTimeoutMs,
    streamIdleTimeoutMs: options.streamIdleTimeoutMs,
    watchdogTickMs: options.watchdogTickMs,
    baseEnv: options.baseEnv,
  });
  const tracker = new ConcurrencyTracker();
  const refresher = new AccountRefresher(store, runner, clock);
  const poller = new UsagePoller(refresher, store, clock);
  const logins = new LoginManager({
    store,
    runner,
    hostHome: config.hostHome,
    accountsRoot: config.accountsRoot,
    baseEnv: options.baseEnv,
    urlWaitMs: options.loginUrlWaitMs,
    totalTimeoutMs: options.loginTotalTimeoutMs,
  });
  const sessions = new SessionBridge();
  const warm = new WarmServerManager({ runner, clock });
  return { config, store, runner, tracker, logins, refresher, poller, sessions, warm, cooldownStreaks: new Map(), clock };
}

const STATE_MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

interface GuardFailure {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isJsonMediaType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "application/json" || mediaType === "application/x-json" || mediaType.endsWith("+json");
}

function hasRequestBody(req: IncomingMessage): boolean {
  const contentLength = req.headers["content-length"];
  if (typeof contentLength === "string" && contentLength.trim().length > 0) {
    return !/^0+$/u.test(contentLength.trim());
  }
  const transferEncoding = req.headers["transfer-encoding"];
  return typeof transferEncoding === "string" && transferEncoding.trim().length > 0;
}

function evaluateRequestGuards(ctx: GatewayContext, req: IncomingMessage, url: URL): GuardFailure | null {
  const method = (req.method ?? "GET").toUpperCase();
  const guardedPath = url.pathname.startsWith("/api/") || url.pathname.startsWith("/v1/");
  if (!ctx.config.allowNonLoopback) {
    const hostName = hostHeaderName(req.headers.host);
    if (hostName === null || !isLoopbackHost(hostName)) {
      return { status: 403, code: "forbidden_host", message: "Host header must target a loopback address." };
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !isLoopbackOrigin(Array.isArray(origin) ? origin[0] : origin)) {
      return { status: 403, code: "forbidden_origin", message: "Origin must be a loopback origin." };
    }
  }
  if (
    (ctx.config.allowNonLoopback || ctx.config.authToken !== null) &&
    guardedPath &&
    !hasValidBearerToken(req.headers.authorization, ctx.config.authToken)
  ) {
    return { status: 401, code: "unauthorized", message: "Authorization: Bearer token is required." };
  }
  if (STATE_MUTATING_METHODS.has(method) && guardedPath && hasRequestBody(req)) {
    const contentType = req.headers["content-type"];
    if (typeof contentType !== "string" || contentType.trim().length === 0 || !isJsonMediaType(contentType)) {
      return { status: 415, code: "unsupported_media_type", message: "Content-Type must be application/json." };
    }
  }
  return null;
}

async function dispatchRequest(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsedUrl = parseRequestUrl(req);
  if (!parsedUrl.ok) {
    sendError(res, 400, parsedUrl.error, "invalid_url");
    return;
  }
  const url = parsedUrl.url;
  const guardFailure = evaluateRequestGuards(ctx, req, url);
  if (guardFailure !== null) {
    req.resume();
    sendJson(res, guardFailure.status, { ok: false, error: { code: guardFailure.code, message: guardFailure.message } });
    return;
  }
  if (await handleApiRequest(ctx, req, res, url)) {
    return;
  }
  if (await handleOpenAiRequest(ctx, req, res, url)) {
    return;
  }
  if (await serveStaticAsset(ctx, req, res, url)) {
    return;
  }
  sendError(res, 404, "Not found.", "not_found");
}

function parseRequestUrl(req: IncomingMessage): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, url: new URL(req.url ?? "/", "http://127.0.0.1") };
  } catch {
    return { ok: false, error: "Request URL is invalid." };
  }
}

async function handleRequestSafely(ctx: GatewayContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await dispatchRequest(ctx, req, res);
  } catch (error) {
    console.error("[agy-gateway] request failed:", redactedErrorMessage(error, 300));
    if (!res.headersSent && !res.destroyed) {
      sendError(res, 500, "Internal server error.", "internal_error");
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

export function createGateway(options: GatewayOptions = {}): Gateway {
  const config = buildConfig(options);
  const context = buildContext(options, config);
  const activeRequests = new Set<Promise<void>>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const task = handleRequestSafely(context, req, res).finally(() => {
      activeRequests.delete(task);
    });
    activeRequests.add(task);
  });
  let closePromise: Promise<void> | null = null;

  const listen = (): Promise<AddressInfo> =>
    new Promise<AddressInfo>((resolve, reject) => {
      const onError = (error: Error): void => {
        reject(error);
      };
      server.once("error", onError);
      server.listen(config.port, config.host, () => {
        server.off("error", onError);
        if (options.startPoller === true) {
          context.poller.start();
        }
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("Server did not expose a TCP address."));
          return;
        }
        resolve(address);
      });
    });

  const shutdown = async (): Promise<void> => {
    await context.poller.stop();
    await context.logins.cancelAll();
    const closed = new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeIdleConnections();
      const forceTimer = setTimeout(() => {
        server.closeAllConnections();
      }, FORCE_CLOSE_GRACE_MS);
      forceTimer.unref();
    });
    if (server.listening) {
      await closed;
    }
    await Promise.allSettled([...activeRequests]);
    await context.warm.stopAll();
    context.sessions.clear();
    context.store.close();
  };

  const close = (): Promise<void> => {
    if (closePromise === null) {
      closePromise = shutdown();
    }
    return closePromise;
  };

  return { server, context, listen, close };
}
