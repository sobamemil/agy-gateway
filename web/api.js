async function request(method, path, body, options = {}) {
  const init = { method, headers: { accept: "application/json" }, ...options };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    return { ok: false, status: 0, data: {} };
  }
  let data = {};
  try {
    const parsed = await response.json();
    data = typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    data = {};
  }
  return { ok: response.ok, status: response.status, data };
}

function accountPath(id, suffix = "") {
  return `/api/accounts/${encodeURIComponent(id)}${suffix}`;
}

export function getOverview() {
  return request("GET", "/api/overview");
}

export function getAccounts() {
  return request("GET", "/api/accounts");
}

export function getLogs(limit = 100) {
  return request("GET", `/api/logs?limit=${limit}`);
}

export function getAnalytics(range = "24h") {
  return request("GET", `/api/analytics?range=${encodeURIComponent(range)}`);
}

export function getModels() {
  return request("GET", "/v1/models");
}

export function getSettings() {
  return request("GET", "/api/settings");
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

export function checkHealth() {
  return request("GET", "/health");
}

export function probeAcpRoute() {
  return request("GET", "/api/router/select?interface=acp&bucket=auto");
}
