export type BindHostCheck = { readonly ok: true; readonly host: string } | { readonly ok: false; readonly error: string };

/** Only loopback literals and localhost are allowed by default. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[/u, "")
    .replace(/\]$/u, "");
  if (normalized === "localhost" || normalized === "::1") {
    return true;
  }
  const match = /^127\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/u.exec(normalized);
  if (match === null) {
    return false;
  }
  return match.slice(1).every((octet) => Number(octet) <= 255);
}

/** Extract the hostname from an HTTP Host header, validating ports and IPv6 brackets. */
export function hostHeaderName(raw: string | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing < 0) {
      return null;
    }
    const host = trimmed.slice(1, closing);
    const rest = trimmed.slice(closing + 1);
    if (host.length === 0 || (rest.length > 0 && !/^:[0-9]+$/u.test(rest))) {
      return null;
    }
    return host.toLowerCase();
  }
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (colonCount === 0) {
    return trimmed.toLowerCase();
  }
  if (colonCount === 1) {
    const separator = trimmed.indexOf(":");
    const host = trimmed.slice(0, separator);
    const port = trimmed.slice(separator + 1);
    if (host.length === 0 || !/^[0-9]+$/u.test(port)) {
      return null;
    }
    return host.toLowerCase();
  }
  return null;
}

function hasAuthToken(authToken: string | null | undefined): boolean {
  return typeof authToken === "string" && authToken.trim().length > 0;
}

/**
 * Non-loopback binds require an explicit allowNonLoopback override (AGY_GATEWAY_ALLOW_NON_LOOPBACK=1)
 * plus a non-empty bearer token (AGY_GATEWAY_AUTH_TOKEN). The default host is always 127.0.0.1.
 */
export function validateBindHost(host: string, allowNonLoopback: boolean, authToken?: string | null): BindHostCheck {
  const trimmed = host.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Bind host must not be empty." };
  }
  if (!allowNonLoopback) {
    if (isLoopbackHost(trimmed)) {
      return { ok: true, host: trimmed };
    }
    return {
      ok: false,
      error: `Refusing to bind to non-loopback host "${trimmed}". Set AGY_GATEWAY_ALLOW_NON_LOOPBACK=1 to override explicitly.`,
    };
  }
  if (!hasAuthToken(authToken)) {
    return {
      ok: false,
      error: "AGY_GATEWAY_AUTH_TOKEN is required when AGY_GATEWAY_ALLOW_NON_LOOPBACK=1.",
    };
  }
  return { ok: true, host: trimmed };
}
