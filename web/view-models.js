import {
  clampPct,
  formatClock,
  formatCompactNumber,
  formatDateLabel,
  formatFullTitle,
  formatLatency,
  formatNumber,
  formatUsd,
  maskAccountStatus,
  maskProxy,
  statusPillKind,
} from "./format.js";
import { t } from "./i18n.js";

const INELIGIBLE_STATUSES = new Set(["paused", "needs_login", "tos_error"]);
const LIFECYCLE_LOG_STATUSES = new Set(["acp_started", "acp_ended", "acp_exit"]);
const DAY_MS = 86_400_000;

function windowVM(raw) {
  if (!raw || typeof raw !== "object") {
    return { pct: null, resetAt: null, disabled: false };
  }
  return { pct: clampPct(raw.remainingPct), resetAt: typeof raw.resetAt === "string" ? raw.resetAt : null, disabled: Boolean(raw.disabled) };
}

export function sortLogsNewestFirst(logs) {
  return [...logs].sort((left, right) => {
    const leftStamp = Date.parse(String(left.timestamp ?? ""));
    const rightStamp = Date.parse(String(right.timestamp ?? ""));
    const byTime = (Number.isFinite(rightStamp) ? rightStamp : 0) - (Number.isFinite(leftStamp) ? leftStamp : 0);
    if (byTime !== 0) {
      return byTime;
    }
    return (right.id ?? 0) - (left.id ?? 0);
  });
}

/** Log VM keeps raw timestamp fields for sorting; callers pass store.logs to buildLogVM. */

export function sortAccounts(accounts) {
  return [...accounts].sort((left, right) => {
    const byPriority = (left.priority ?? 0) - (right.priority ?? 0);
    if (byPriority !== 0) {
      return byPriority;
    }
    const byCreated = String(left.createdAt ?? "").localeCompare(String(right.createdAt ?? ""));
    if (byCreated !== 0) {
      return byCreated;
    }
    return String(left.alias ?? "").localeCompare(String(right.alias ?? ""));
  });
}

export function buildAccountVM(account, priorityIndex) {
  const quota = account.quota && typeof account.quota === "object" ? account.quota : null;
  const status = maskAccountStatus(account);
  const hasQuota = quota !== null;
  const thirdParty = hasQuota ? { h5: windowVM(quota.thirdParty5h), weekly: windowVM(quota.thirdPartyWeekly) } : null;
  return {
    account,
    alias: account.alias,
    kind: account.mode === "host" ? "host" : "isolated",
    kindLabel: account.mode === "host" ? t("account.host") : t("account.isolated"),
    priorityIndex,
    status,
    statusPill: statusPillKind(status.key),
    proxyLabel: maskProxy(account.proxyUrl),
    hasQuota,
    paused: account.status === "paused",
    gemini: hasQuota ? { h5: windowVM(quota.gemini5h), weekly: windowVM(quota.geminiWeekly) } : null,
    claude3p: hasQuota ? { unsupported: thirdParty.h5.disabled && thirdParty.weekly.disabled, h5: thirdParty.h5, weekly: thirdParty.weekly } : null,
  };
}

export function buildAccountVMs(accounts) {
  return sortAccounts(accounts).map((account, index) => buildAccountVM(account, index));
}

function meanPct(values) {
  const numeric = values.filter((value) => typeof value === "number" && Number.isFinite(value));
  if (numeric.length === 0) {
    return null;
  }
  return Math.round(numeric.reduce((sum, value) => sum + value, 0) / numeric.length);
}

function windowPct(window) {
  if (!window || window.disabled) {
    return null;
  }
  return clampPct(window.remainingPct);
}

export function computeQuotaKpis(accounts) {
  const eligible = accounts.filter((account) => account.quota && !INELIGIBLE_STATUSES.has(account.status));
  if (eligible.length === 0) {
    return { gemini: { mode: "empty" }, claude: { mode: "empty" } };
  }
  const gemini = {
    mode: "dual",
    h5: meanPct(eligible.map((account) => windowPct(account.quota.gemini5h))),
    weekly: meanPct(eligible.map((account) => windowPct(account.quota.geminiWeekly))),
  };
  if (gemini.h5 === null && gemini.weekly === null) {
    gemini.mode = "empty";
  }
  const supported3p = eligible.filter((account) => !(account.quota.thirdParty5h?.disabled && account.quota.thirdPartyWeekly?.disabled));
  if (supported3p.length === 0) {
    return { gemini, claude: { mode: "unsupported" } };
  }
  const claude = {
    mode: "dual",
    h5: meanPct(supported3p.map((account) => windowPct(account.quota.thirdParty5h))),
    weekly: meanPct(supported3p.map((account) => windowPct(account.quota.thirdPartyWeekly))),
  };
  if (claude.h5 === null && claude.weekly === null) {
    claude.mode = "empty";
  }
  return { gemini, claude };
}

export function computeAccountsKpi(overview, accounts, accountsLoaded = Array.isArray(accounts)) {
  const counts = overview?.accounts;
  let total;
  let paused;
  let needsLogin;
  let tosError;
  let disabled;
  if (accountsLoaded && Array.isArray(accounts)) {
    total = accounts.length;
    paused = accounts.filter((account) => account.status === "paused").length;
    needsLogin = accounts.filter((account) => account.status === "needs_login").length;
    tosError = accounts.filter((account) => account.status === "tos_error").length;
    disabled = accounts.filter((account) => account.status === "disabled").length;
  } else if (counts && typeof counts.total === "number") {
    total = counts.total;
    paused = counts.paused ?? 0;
    needsLogin = counts.needsLogin ?? 0;
    tosError = counts.tosError ?? 0;
    disabled = counts.disabled ?? 0;
  } else {
    total = 0;
    paused = 0;
    needsLogin = 0;
    tosError = 0;
    disabled = 0;
  }
  const unavailable = needsLogin + tosError + disabled;
  const inactive = paused + unavailable;
  return {
    value: `${Math.max(0, total - inactive)} / ${total}`,
    foot: total === 0 ? t("kpi.noAccounts") : t("kpi.accountsFoot", { paused, unavailable }),
  };
}

function cacheHitPctFromOverview(overview) {
  const today = overview?.requestsToday;
  if (!today || typeof today !== "object") {
    return null;
  }
  const reuse = typeof today.stickyReuseCount === "number" ? today.stickyReuseCount : 0;
  const cacheTokens = typeof today.totalCacheReadTokens === "number" ? today.totalCacheReadTokens : 0;
  if (reuse <= 0 && cacheTokens <= 0) {
    return null;
  }
  const pct = typeof today.cacheHitRatePct === "number" && Number.isFinite(today.cacheHitRatePct)
    ? today.cacheHitRatePct
    : (today.requests > 0 ? (reuse / today.requests) * 100 : 0);
  return Math.round(pct);
}

function cacheHitPctFromLogs(logs, now) {
  let openai = 0;
  let reused = 0;
  for (const log of logs) {
    const stamp = Date.parse(log.timestamp);
    if (!Number.isFinite(stamp) || now - stamp > DAY_MS || stamp - now > 60_000) {
      continue;
    }
    if (LIFECYCLE_LOG_STATUSES.has(log.status) || !String(log.interface ?? "").startsWith("openai")) {
      continue;
    }
    openai += 1;
    if (log.cacheReused === true) {
      reused += 1;
    }
  }
  if (reused <= 0 || openai <= 0) {
    return null;
  }
  return Math.round((reused / openai) * 100);
}

export function computeCacheHitPct(logs, logsLoaded, overview, now = Date.now()) {
  const fromOverview = cacheHitPctFromOverview(overview);
  if (fromOverview !== null) {
    return fromOverview;
  }
  return logsLoaded ? cacheHitPctFromLogs(logs, now) : null;
}

export function computeCallsKpi(logs, logsLoaded, overview) {
  const now = Date.now();
  let calls = 0;
  let failovers = 0;
  let successes = 0;
  if (logsLoaded) {
    for (const log of logs) {
      const stamp = Date.parse(log.timestamp);
      if (!Number.isFinite(stamp) || now - stamp > DAY_MS || stamp - now > 60_000) {
        continue;
      }
      if (LIFECYCLE_LOG_STATUSES.has(log.status)) {
        continue;
      }
      calls += 1;
      failovers += typeof log.failoverAttempts === "number" ? Math.max(0, log.failoverAttempts) : 0;
      if (log.status === "success") {
        successes += 1;
      }
    }
  } else if (overview?.requestsToday) {
    calls = overview.requestsToday.requests ?? 0;
    successes = Math.max(0, calls - (overview.requestsToday.failures ?? 0));
  }
  const rate = calls > 0 ? Math.round((successes / calls) * 100) : 0;
  const cachePct = computeCacheHitPct(logs, logsLoaded, overview, now);
  let foot = t("kpi.recentNoCalls");
  if (calls > 0) {
    foot = t("kpi.recentSuccess", { rate });
    if (cachePct !== null) {
      foot += t("kpi.cacheHit", { pct: cachePct });
    }
  }
  return {
    value: `${formatNumber(calls)} / ${formatNumber(failovers)}`,
    foot,
  };
}

export function interfaceInfo(rawName) {
  const name = typeof rawName === "string" ? rawName : "";
  if (name === "openai" || name.startsWith("openai")) {
    return { key: "openai", label: "OpenAI /v1" };
  }
  if (name.startsWith("acp")) {
    return { key: "acp", label: "ACP" };
  }
  return { key: "other", label: t("logs.ifaceOther") };
}

export function logStatusInfo(log) {
  switch (log.status) {
    case "success":
      return { key: "success", label: t("logs.statusSuccess"), pill: "ok" };
    case "rate_limited":
      return { key: "rate_limited", label: t("logs.statusRateLimited"), pill: "warn" };
    case "error":
      return log.httpStatus === 429
        ? { key: "rate_limited", label: t("logs.statusRateLimited"), pill: "warn" }
        : { key: "error", label: t("logs.statusError"), pill: "danger" };
    case "cancelled":
      return { key: "cancelled", label: t("logs.statusCancelled"), pill: "pause" };
    case "acp_started":
      return { key: "acp_started", label: t("logs.statusStarted"), pill: "login" };
    case "acp_ended":
      return { key: "acp_ended", label: t("logs.statusEnded"), pill: "pause" };
    case "acp_exit":
      return { key: "acp_exit", label: t("logs.statusExit"), pill: "pause" };
    default:
      return { key: "unknown", label: t("logs.statusError"), pill: "danger" };
  }
}

function tokenValue(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function buildLogVM(log) {
  const date = new Date(log.timestamp);
  const validDate = !Number.isNaN(date.getTime());
  const iface = interfaceInfo(log.interface);
  const status = logStatusInfo(log);
  const input = tokenValue(log.promptTokens);
  const output = tokenValue(log.completionTokens);
  const cacheRaw = tokenValue(log.cacheReadTokens) ?? tokenValue(log.cacheTokens);
  const cache = cacheRaw !== null && cacheRaw > 0 ? cacheRaw : null;
  const cacheReused = log.cacheReused === true;
  const lifecycle = log.status !== "success";
  const allEmpty = (input ?? 0) === 0 && (output ?? 0) === 0 && cache === null && !cacheReused;
  const tokensEmpty = allEmpty && lifecycle;
  return {
    id: log.id,
    timestamp: log.timestamp,
    timeLabel: validDate ? formatClock(date) : "–",
    dateLabel: validDate ? formatDateLabel(date) : "",
    fullTimeTitle: validDate ? formatFullTitle(date) : "",
    ifaceKey: iface.key,
    ifaceLabel: iface.label,
    modelLabel: typeof log.model === "string" && log.model.length > 0 ? log.model : null,
    accountAlias: typeof log.accountAlias === "string" && log.accountAlias.length > 0 ? log.accountAlias : null,
    failoverCount: typeof log.failoverAttempts === "number" ? log.failoverAttempts : 0,
    statusKey: status.key,
    statusLabel: status.label,
    statusPill: status.pill,
    errorText: typeof log.error === "string" && log.error.length > 0 ? log.error : null,
    tokensEmpty,
    cacheReused,
    tokens: { input, output, cache },
    latencyMs: typeof log.latencyMs === "number" && Number.isFinite(log.latencyMs) ? log.latencyMs : null,
    raw: log,
  };
}

export function computeCallsSummaryKpi(logs, logsLoaded, overview, analytics24h) {
  const summary = analytics24h?.summary;
  if (summary && typeof summary.totalRequests === "number") {
    const calls = summary.totalRequests;
    const rate = Math.round(summary.successRatePct ?? 0);
    const cachePct = Math.round(summary.cacheHitRatePct ?? 0);
    const foot = calls === 0 ? t("kpi.noCalls") : t("kpi.callsFoot", { rate, pct: cachePct });
    return { value: t("common.callsUnit", { value: formatNumber(calls) }), foot };
  }
  const legacy = computeCallsKpi(logs, logsLoaded, overview);
  const callsOnly = legacy.value.split("/")[0].trim();
  const cachePct = computeCacheHitPct(logs, logsLoaded, overview);
  const hasCalls = callsOnly !== "0";
  const rateMatch = legacy.foot.match(/(\d+)%/u);
  const rate = rateMatch ? rateMatch[1] : "0";
  const foot = !hasCalls
    ? t("kpi.noCalls")
    : cachePct !== null
      ? t("kpi.callsFoot", { rate, pct: cachePct })
      : t("kpi.callsFoot", { rate, pct: 0 });
  return { value: t("common.callsUnit", { value: callsOnly }), foot };
}

export function computeSavingsKpi(analytics24h) {
  const summary = analytics24h?.summary;
  if (!summary || typeof summary.estimatedSavedUsd !== "number") {
    return { value: "$0.00", foot: t("kpi.noCalls"), empty: true };
  }
  const calls = typeof summary.totalRequests === "number" ? summary.totalRequests : 0;
  if (calls === 0) {
    return { value: "$0.00", foot: t("kpi.noCalls"), empty: true };
  }
  const tokens = typeof summary.totalTokens === "number" ? summary.totalTokens : 0;
  return {
    value: formatUsd(summary.estimatedSavedUsd),
    foot: t("kpi.savingsFoot", { tokens: formatCompactNumber(tokens) }),
    empty: false,
  };
}

export function filterLogs(logs, filter, query = "") {
  let result = logs;
  if (filter === "openai") {
    result = result.filter((log) => log.ifaceKey === "openai");
  } else if (filter === "acp") {
    result = result.filter((log) => log.ifaceKey === "acp");
  } else if (filter === "issues") {
    result = result.filter((log) => log.statusKey === "error" || log.statusKey === "rate_limited" || log.failoverCount > 0);
  }
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) {
    return result;
  }
  return result.filter((log) => {
    const haystack = [log.modelLabel, log.accountAlias, log.ifaceLabel, log.statusLabel, log.errorText].filter(Boolean).join(" ").toLowerCase();
    return haystack.includes(needle);
  });
}

export function formatLatencyLabel(latencyMs) {
  return formatLatency(latencyMs);
}
