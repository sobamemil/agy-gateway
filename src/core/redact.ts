const REDACTED = "[REDACTED]";

const SECRET_QUERY_PARAMETERS = new Set([
  "code",
  "access_token",
  "refresh_token",
  "id_token",
  "token",
  "auth",
  "authorization",
  "secret",
  "client_secret",
  "password",
  "passwd",
  "key",
  "api_key",
  "apikey",
  "state",
  "code_verifier",
  "oauth_token",
  "oauth_verifier",
  "session",
]);

const TOKEN_SHAPE_PATTERNS: readonly RegExp[] = [
  /ya29\.[A-Za-z0-9._~-]+/g,
  /1\/\/[0-9A-Za-z_-]{10,}/g,
  /4\/[0-9A-Za-z_-]{10,}/g,
  /AIza[A-Za-z0-9_-]{20,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

const URL_USERINFO_PATTERN = /(?<![a-zA-Z])([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/?#]*@)/g;
const URL_USERINFO_TEST_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s/?#]*@/u;

const LABELLED_SECRET_PATTERN =
  /((?<![A-Za-z0-9_.-])(?:[A-Za-z0-9_.-]*)(?:access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|oauth[_-]?token|api[_-]?key|auth[_-]?token|password|passwd|secret|token)|\b(?:authorization[_-]?code|auth[_-]?code|verification[_-]?code|authorization|code))\b(\s*[:=]\s*)(?:\[REDACTED\]|(?:Bearer|Basic)\s+[^\s,;}\]&]+|"[^"]*"|'[^']*'|[^\s,;}\]&]+)/gi;

const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

const JSON_SECRET_PATTERN =
  /"([A-Za-z0-9_.-]*(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|id[_-]?token|auth(?:orization)?|token))"\s*:\s*"(?:[^"\\]|\\.)*"/gi;

const URL_QUERY_PATTERN = /([?&])([A-Za-z0-9_.-]+)=([^&#\s"']*)/g;

function redactUrlQueryParameter(match: string, separator: string, key: string, value: string): string {
  if (!SECRET_QUERY_PARAMETERS.has(key.toLowerCase())) {
    return match;
  }
  if (value.length === 0) {
    return `${separator}${key}=${REDACTED}`;
  }
  return `${separator}${key}=${REDACTED}`;
}

function redactQueryString(text: string): string {
  return text.replace(URL_QUERY_PATTERN, redactUrlQueryParameter);
}

/**
 * Mask-before-slice redaction for OAuth codes, bearer tokens, and labelled secrets.
 * Always call this on raw error output BEFORE truncating it for display or persistence.
 */
export function redactSecrets(raw: string): string {
  const withoutUserinfo = raw.replace(URL_USERINFO_PATTERN, (_match, scheme: string) => `${scheme}${REDACTED}@`);
  const withoutJson = withoutUserinfo.replace(JSON_SECRET_PATTERN, (_match, key: string) => `"${key}":"${REDACTED}"`);
  const withoutLabelled = withoutJson.replace(
    LABELLED_SECRET_PATTERN,
    (match, key: string, separator: string) => {
      if (key.toLowerCase() === "code" && !separator.includes("=")) {
        return match;
      }
      return `${key}${separator}${REDACTED}`;
    },
  );
  const withoutBearer = withoutLabelled.replace(BEARER_PATTERN, (_match, scheme: string) => `${scheme} ${REDACTED}`);
  const withoutQuery = redactQueryString(withoutBearer);
  return TOKEN_SHAPE_PATTERNS.reduce((current, pattern) => current.replace(pattern, REDACTED), withoutQuery);
}

/** Mask userinfo and strip any query/hash portion of a proxy URL for API views, logs, and UI. */
export function maskProxyUrl(proxyUrl: string | null): string | null {
  if (proxyUrl === null || proxyUrl.length === 0) {
    return proxyUrl;
  }
  const withoutQueryOrHash = proxyUrl.replace(/[?#].*$/su, "");
  return withoutQueryOrHash.replace(URL_USERINFO_PATTERN, (_match, scheme: string) => `${scheme}${REDACTED}@`);
}

export function hasProxyAuth(proxyUrl: string | null): boolean {
  return typeof proxyUrl === "string" && URL_USERINFO_TEST_PATTERN.test(proxyUrl);
}

/** Truncate by Unicode code points after redaction. Never slice raw secrets. */
export function truncateCodePoints(text: string, maxCharacters: number): string {
  if (maxCharacters <= 0) {
    return "";
  }
  const characters: string[] = [];
  for (const character of text) {
    if (characters.length >= maxCharacters) {
      return `${characters.join("")}...`;
    }
    characters.push(character);
  }
  return characters.join("");
}

/** Redact first, then truncate. This ordering is mandatory for all error surfaces. */
export function redactAndTrim(raw: string, maxCharacters: number): string {
  return truncateCodePoints(redactSecrets(raw), maxCharacters);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return "Unknown error";
}

export function redactedErrorMessage(error: unknown, maxCharacters = 300): string {
  return redactAndTrim(errorMessage(error), maxCharacters);
}
