const PROBE_TIMEOUT_MS = 6_000;
const READ_TIMEOUT_MS = 15_000;

async function request(method, path, body, options = {}) {
  const { timeoutMs = null, ...fetchOpts } = options;
  const init = { method, headers: { accept: "application/json", ...(fetchOpts.headers ?? {}) }, ...fetchOpts };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const canAbort = typeof AbortController === "function" && typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0;
  const controller = canAbort && !init.signal ? new AbortController() : null;
  let timer = null;
  let timedOut = false;
  if (controller) {
    init.signal = controller.signal;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  try {
    const response = await fetch(path, init);
    let data = {};
    try {
      const parsed = await response.json();
      data = typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch (parseErr) {
      if (timedOut || (parseErr && typeof parseErr === "object" && parseErr.name === "AbortError")) {
        return { ok: false, status: 0, timedOut: true, data: {} };
      }
      data = {};
    }
    return { ok: response.ok, status: response.status, timedOut: false, data };
  } catch (err) {
    const aborted = timedOut || (err && typeof err === "object" && err.name === "AbortError");
    return { ok: false, status: 0, timedOut: Boolean(aborted), data: {} };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function accountPath(id, suffix = "") {
  return `/api/accounts/${encodeURIComponent(id)}${suffix}`;
}

export function getOverview(options = {}) {
  return request("GET", "/api/overview", undefined, { timeoutMs: READ_TIMEOUT_MS, ...options });
}

export function getAccounts(options = {}) {
  return request("GET", "/api/accounts", undefined, { timeoutMs: READ_TIMEOUT_MS, ...options });
}

export function getLogs(limit = 100, options = {}) {
  return request("GET", `/api/logs?limit=${limit}`, undefined, { timeoutMs: READ_TIMEOUT_MS, ...options });
}

export function getAnalytics(range = "24h", options = {}) {
  return request("GET", `/api/analytics?range=${encodeURIComponent(range)}`, undefined, { timeoutMs: READ_TIMEOUT_MS, ...options });
}

export function getModels(options = {}) {
  return request("GET", "/v1/models", undefined, { timeoutMs: PROBE_TIMEOUT_MS, ...options });
}

export function getSettings(options = {}) {
  return request("GET", "/api/settings", undefined, { timeoutMs: READ_TIMEOUT_MS, ...options });
}

export function patchSettings(patch) {
  return request("PATCH", "/api/settings", patch);
}

export function startLogin(alias, proxyUrl) {
  const body = proxyUrl ? { alias, proxyUrl } : { alias };
  return request("POST", "/api/accounts/login/start", body);
}

export function submitLoginCode(sessionId, code) {
  return request("POST", `/api/accounts/login/${encodeURIComponent(sessionId)}/code`, { code });
}

export function submitLoginPlan(sessionId, planIndex) {
  return request("POST", `/api/accounts/login/${encodeURIComponent(sessionId)}/plan`, { planIndex });
}

export function cancelLogin(sessionId) {
  return request("POST", `/api/accounts/login/${encodeURIComponent(sessionId)}/cancel`, {}, { keepalive: true });
}

export function reorderAccounts(ids) {
  return request("PUT", "/api/accounts/reorder", { ids });
}

export function refreshAllAccounts() {
  return request("POST", "/api/accounts/refresh-all");
}

export function refreshAccount(id) {
  return request("POST", accountPath(id, "/refresh"));
}

export function patchAccount(id, patch) {
  return request("PATCH", accountPath(id), patch);
}

export function deleteAccount(id) {
  return request("DELETE", accountPath(id));
}

export function importHostAccount() {
  return request("POST", "/api/accounts/import-host");
}

export function checkHealth(options = {}) {
  return request("GET", "/health", undefined, { timeoutMs: PROBE_TIMEOUT_MS, ...options });
}

export function probeAcpRoute(options = {}) {
  return request("GET", "/api/router/select?interface=acp&bucket=auto", undefined, { timeoutMs: PROBE_TIMEOUT_MS, ...options });
}
