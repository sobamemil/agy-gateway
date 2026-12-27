import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { GatewayContext } from "./context.js";
import { sendError, sendMethodNotAllowed } from "./http-util.js";

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
]);

const STATIC_METHODS = ["GET", "HEAD"] as const;

function decodePathname(pathname: string): string | null {
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded.includes("\0") || decoded.includes("\\")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

interface StaticTarget {
  readonly filePath: string;
  readonly fileName: string;
}

/** Allowlist-by-extension + containment check. Traversal, dotfiles, and backslashes never resolve. */
function resolveStaticTarget(webDir: string, rawPathname: string): StaticTarget | null {
  const decoded = decodePathname(rawPathname);
  if (decoded === null || !decoded.startsWith("/")) {
    return null;
  }
  if (decoded.length > 1 && decoded.endsWith("/")) {
    return null;
  }
  const segments = decoded.split("/").filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === "." || segment === ".." || segment.startsWith("."))) {
    return null;
  }
  const relPath = segments.length === 0 ? "index.html" : segments.join("/");
  const extension = extname(relPath).toLowerCase();
  if (!CONTENT_TYPES.has(extension)) {
    return null;
  }
  const webRoot = resolve(webDir);
  const filePath = resolve(webRoot, relPath);
  const rel = relative(webRoot, filePath);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  return { filePath, fileName: relPath };
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function contentTypeFor(fileName: string): string {
  return CONTENT_TYPES.get(extname(fileName).toLowerCase()) ?? "application/octet-stream";
}

/** Serve allowlisted local web assets. Returns true when a response was sent. */
export async function serveStaticAsset(
  ctx: GatewayContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  const target = resolveStaticTarget(ctx.config.webDir, url.pathname);
  if (target === null) {
    return false;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendMethodNotAllowed(res, STATIC_METHODS);
    return true;
  }
  const content = await readFile(target.filePath).catch((error: unknown) => {
    if (!isMissingFileError(error)) {
      console.error("[agy-gateway] static asset read failed:", target.fileName);
    }
    return null;
  });
  if (content === null) {
    if (!res.writableEnded && !res.destroyed) {
      sendError(res, 404, "Static asset not found.", "not_found");
    }
    return true;
  }
  res.writeHead(200, {
    "content-type": contentTypeFor(target.fileName),
    "content-length": String(content.byteLength),
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  res.end(req.method === "HEAD" ? undefined : content);
  return true;
}
