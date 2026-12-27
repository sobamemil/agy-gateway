const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function maskAccountStatus(account, now = Date.now()) {
  if (account.status === "paused") return { key: "paused", label: "일시정지" };
  if (account.status === "needs_login") return { key: "login", label: "로그인 필요" };
  if (account.status === "tos_error") return { key: "blocked", label: "차단 감지" };
  if (account.status === "disabled") return { key: "exhausted", label: "한도 소진" };
  if (account.status === "error") return { key: "waiting", label: "대기" };
  if (account.cooldownUntil && Date.parse(account.cooldownUntil) > now) return { key: "waiting", label: "대기" };
  return { key: "ok", label: "정상" };
}

export function statusPillKind(key) {
  switch (key) {
    case "paused": return "pause";
    case "login": return "login";
    case "blocked": return "danger";
    case "exhausted": return "warn";
    case "waiting": return "wait";
    default: return "ok";
  }
}

export function quotaTone(pct) {
  if (pct > 50) return "ok";
  if (pct >= 15) return "warn";
  return "crit";
}

export function clampPct(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function formatCountdown(resetAt, now = Date.now()) {
  if (!resetAt) {
    return "초기화 정보 없음";
  }
  const target = Date.parse(resetAt);
  if (!Number.isFinite(target)) {
    return "초기화 정보 없음";
  }
  const remaining = target - now;
  if (remaining < MINUTE_MS) {
    return "곧 초기화";
  }
  const totalMinutes = Math.floor(remaining / MINUTE_MS);
  if (totalMinutes < 60) {
    return `${totalMinutes}분 후 초기화`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return minutes === 0 ? `${totalHours}시간 후 초기화` : `${totalHours}시간 ${minutes}분 후 초기화`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours === 0 ? `${days}일 후 초기화` : `${days}일 ${hours}시간 후 초기화`;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

export function formatClock(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "–";
  }
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function formatDateLabel(value, now = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay ? "오늘" : `${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
}

export function formatFullTitle(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleString("ko-KR", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function formatElapsed(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return hours > 0 ? `${pad2(hours)}:${pad2(minutes)}:${pad2(rest)}` : `${pad2(minutes)}:${pad2(rest)}`;
}

export function formatNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "–";
}

export function formatCompactNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return "–";
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 1 : 2)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  }
  return String(Math.round(value));
}

export function formatUsd(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return "$0.00";
  }
  if (value < 0.01) {
    return `$${value.toFixed(4)}`;
  }
  if (value < 100) {
    return `$${value.toFixed(2)}`;
  }
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatRelativeTime(value, now = Date.now()) {
  if (!value) {
    return "기록 없음";
  }
  const stamp = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(stamp)) {
    return "기록 없음";
  }
  const diffMs = Math.max(0, now - stamp);
  if (diffMs < MINUTE_MS) {
    return "방금 전";
  }
  const minutes = Math.floor(diffMs / MINUTE_MS);
  if (minutes < 60) {
    return `${minutes}분 전`;
  }
  const hours = Math.floor(diffMs / HOUR_MS);
  if (hours < 24) {
    return `${hours}시간 전`;
  }
  const days = Math.floor(diffMs / DAY_MS);
  return `${days}일 전`;
}

export function formatLatency(latencyMs) {
  if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs)) {
    return "–";
  }
  if (latencyMs < 1000) {
    return `${Math.round(latencyMs)}ms`;
  }
  return `${(latencyMs / 1000).toFixed(1)}s`;
}

export function maskProxy(proxyUrl) {
  if (typeof proxyUrl !== "string" || proxyUrl.trim() === "") {
    return null;
  }
  try {
    const parsed = new URL(proxyUrl);
    if (!parsed.hostname) {
      return "프록시 설정됨";
    }
    const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
    return `프록시 · ${host}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "프록시 설정됨";
  }
}

export function proxyHostPort(proxyUrl) {
  if (typeof proxyUrl !== "string" || proxyUrl.trim() === "") {
    return null;
  }
  try {
    const parsed = new URL(proxyUrl);
    if (!parsed.hostname) {
      return null;
    }
    const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
    return `${host}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return null;
  }
}

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);

export function validateProxyInput(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (trimmed === "") {
    return { ok: true, value: null };
  }
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol) || parsed.hostname.length === 0) {
      return { ok: false, value: null };
    }
    return { ok: true, value: parsed.toString() };
  } catch {
    return { ok: false, value: null };
  }
}

export function validateAliasInput(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (trimmed.length === 0) {
    return { ok: false, value: "", message: "표시 이름을 입력하세요." };
  }
  if ([...trimmed].length > 40) {
    return { ok: false, value: trimmed, message: "표시 이름은 40자 이하로 입력하세요." };
  }
  if (/[\p{Cc}\p{Cf}]/u.test(trimmed)) {
    return { ok: false, value: trimmed, message: "이미 사용 중인 표시 이름입니다. 다른 이름을 입력하세요." };
  }
  return { ok: true, value: trimmed, message: "" };
}

export function strategyShort(strategy) {
  if (strategy === "auto") return "자동";
  if (strategy === "reset_drain") return "Reset-Drain";
  if (strategy === "highest_remaining") return "잔여량 최대";
  return "Fill-First";
}

export function isStrategyMono(strategy) {
  return strategy === "fill_first" || strategy === "reset_drain";
}

export function hoursToMs(hours) {
  return hours * HOUR_MS;
}

export function daysToMs(days) {
  return days * DAY_MS;
}
