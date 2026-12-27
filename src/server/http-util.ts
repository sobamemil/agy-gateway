import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { redactedErrorMessage } from "../core/redact.js";

const DEFAULT_BODY_LIMIT_BYTES = 1_048_576;
const MAX_CHAT_BODY_BYTES = 16_777_216;

export type BodyReadResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: number; readonly error: string };

/** Constant-time bearer token check for non-loopback /api and /v1 requests. */
export function hasValidBearerToken(
  headerValue: string | readonly string[] | undefined,
  expected: string | null,
): boolean {
  if (expected === null || expected.length === 0) {
    return false;
  }
  const raw = typeof headerValue === "string" ? headerValue : Array.isArray(headerValue) ? headerValue[0] : undefined;
  if (typeof raw !== "string") {
    return false;
  }
  const match = /^Bearer[ \t]+(\S+)\s*$/iu.exec(raw);
  if (match === null) {
    return false;
  }
  const provided = Buffer.from(match[1], "utf8");
  const wanted = Buffer.from(expected, "utf8");
  if (provided.length === 0) {
    return false;
  }
  if (provided.length !== wanted.length) {
    timingSafeEqual(wanted, wanted);
    return false;
  }
  return timingSafeEqual(provided, wanted);
}

export function newIdentifier(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, "")}`;
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendError(res: ServerResponse, status: number, error: string, code: string | null = null): void {
  sendJson(res, status, { ok: false, error: redactedErrorMessage(error, 500), code });
}

export function sendMethodNotAllowed(res: ServerResponse, allowed: readonly string[]): void {
  sendJson(
    res,
    405,
    { ok: false, error: "Method not allowed." },
    { allow: allowed.join(", ") },
  );
}

export function sendSseHeaders(res: ServerResponse, extraHeaders: Readonly<Record<string, string>> = {}): void {
  if (res.headersSent || res.destroyed) {
    return;
  }
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.flushHeaders();
}

export function safeWrite(res: ServerResponse, chunk: string): boolean {
  if (res.writableEnded || res.destroyed) {
    return false;
  }
  return res.write(chunk);
}

export function readJsonBody(req: IncomingMessage, limitBytes: number = DEFAULT_BODY_LIMIT_BYTES): Promise<BodyReadResult> {
  const deferred = Promise.withResolvers<BodyReadResult>();
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const onData = (chunk: Buffer): void => {
    if (settled) {
      return;
    }
    size += chunk.length;
    if (size > limitBytes) {
      settle({ ok: false, status: 413, error: "Request body is too large." });
      req.resume();
      return;
    }
    chunks.push(chunk);
  };
  const onEnd = (): void => {
    if (settled) {
      return;
    }
    if (size === 0) {
      settle({ ok: false, status: 400, error: "Request body is required." });
      return;
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    settle(parseJsonBody(raw));
  };
  const onError = (error: Error): void => {
    settle({ ok: false, status: 400, error: redactedErrorMessage(error, 200) });
  };
  const onAborted = (): void => {
    settle({ ok: false, status: 400, error: "Request body was aborted." });
  };
  const onClose = (): void => {
    if (!req.complete) {
      settle({ ok: false, status: 400, error: "Request body was aborted." });
    }
  };
  function cleanup(): void {
    req.off("data", onData);
    req.off("end", onEnd);
    req.off("error", onError);
    req.off("aborted", onAborted);
    req.off("close", onClose);
  }
  function settle(result: BodyReadResult): void {
    if (settled) {
      return;
    }
    settled = true;
    cleanup();
    deferred.resolve(result);
  }
  if (req.aborted || (req.destroyed && !req.complete)) {
    settle({ ok: false, status: 400, error: "Request body was aborted." });
    return deferred.promise;
  }
  req.on("data", onData);
  req.on("end", onEnd);
  req.on("error", onError);
  req.on("aborted", onAborted);
  req.on("close", onClose);
  return deferred.promise;
}

function parseJsonBody(raw: string): BodyReadResult {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, error: "Request body must be valid JSON." };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodePathSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function parseLimit(raw: string | null, fallback: number, maximum: number): number {
  if (raw === null) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.min(parsed, maximum);
}

export { DEFAULT_BODY_LIMIT_BYTES, MAX_CHAT_BODY_BYTES };
