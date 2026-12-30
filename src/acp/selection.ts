const SAFE_CONVERSATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

/** Strict single-segment check so conversation IDs cannot traverse outside account homes. */
export function isSafeConversationId(value: string): boolean {
  if (!SAFE_CONVERSATION_ID_PATTERN.test(value)) {
    return false;
  }
  return value !== "." && value !== ".." && !value.includes("..");
}

export interface SelectedAccount {
  readonly id: string;
  readonly alias: string;
  readonly mode?: "host" | "isolated";
  readonly homePath: string;
  readonly proxyUrl: string | null;
  readonly hasProxyAuth?: boolean;
}

export type AcpSelection =
  | {
      readonly ok: true;
      readonly account: SelectedAccount;
      readonly reason: string;
      readonly reserved?: boolean;
      readonly sessionId?: string;
      readonly alreadySelected?: boolean;
    }
  | { readonly ok: false; readonly reason: string; readonly retryAfterMs: number | null; readonly detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSelectedAccount(raw: unknown): SelectedAccount | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    typeof raw.alias !== "string" ||
    raw.alias.length === 0 ||
    typeof raw.homePath !== "string" ||
    raw.homePath.length === 0
  ) {
    return null;
  }
  const mode = raw.mode;
  if (mode !== undefined && mode !== "isolated" && mode !== "host") {
    return null;
  }
  let proxyUrl: string | null = null;
  if (raw.proxyUrl !== undefined && raw.proxyUrl !== null) {
    if (typeof raw.proxyUrl !== "string") {
      return null;
    }
    if (raw.proxyUrl.length > 0 && raw.proxyUrl.trim().length === 0) {
      return null;
    }
    proxyUrl = raw.proxyUrl.length > 0 ? raw.proxyUrl : null;
  }
  let hasProxyAuth = false;
  if (raw.hasProxyAuth !== undefined) {
    if (typeof raw.hasProxyAuth !== "boolean") {
      return null;
    }
    hasProxyAuth = raw.hasProxyAuth;
  }
  if (hasProxyAuth && proxyUrl === null) {
    return null;
  }
  return { id: raw.id, alias: raw.alias, mode, homePath: raw.homePath, proxyUrl, ...(hasProxyAuth ? { hasProxyAuth } : {}) };
}

export function acpSelectionFromPayload(payload: unknown): AcpSelection | null {
  if (!isRecord(payload) || typeof payload.ok !== "boolean") {
    return null;
  }
  if (payload.ok) {
    const account = parseSelectedAccount(payload.account);
    if (account === null) {
      return null;
    }
    const reserved = payload.reserved === true;
    const alreadySelected = payload.alreadySelected === true;
    const sessionId = typeof payload.sessionId === "string" && payload.sessionId.length > 0 ? payload.sessionId : undefined;
    return {
      ok: true,
      account,
      reason: typeof payload.reason === "string" ? payload.reason : "selected",
      ...(reserved ? { reserved } : {}),
      ...(alreadySelected ? { alreadySelected } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
    };
  }
  return {
    ok: false,
    reason: typeof payload.reason === "string" ? payload.reason : "selection_failed",
    retryAfterMs: typeof payload.retryAfterMs === "number" ? payload.retryAfterMs : null,
    detail: typeof payload.detail === "string" ? payload.detail : "No eligible account is available.",
  };
}
