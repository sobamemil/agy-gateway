import { h, clear, pill, makeButton, setBusy } from "./dom.js";
import { copyButton } from "./copy.js";
import { store, actions } from "./state.js";
import { formatClock, formatLatency, strategyShort } from "./format.js";
import { t } from "./i18n.js";

const ACP_REASON_KEYS = new Map([
  ["no_accounts", "acp.no_accounts"],
  ["no_eligible_accounts", "acp.no_eligible_accounts"],
  ["all_exhausted", "acp.all_exhausted"],
  ["all_cooling_down", "acp.all_cooling_down"],
  ["all_at_capacity", "acp.all_at_capacity"],
]);

export function formatCheckLabel(item) {
  if (item.kind === "health") return "GET /health";
  if (item.kind === "models") return "GET /v1/models";
  if (item.kind === "acp") return t("acp.probeLabel");
  return String(item.label ?? "");
}

function formatProbeError(item) {
  if (item.thrown) return t("common.unknownError");
  if (item.timedOut) return t("common.timeout");
  if (item.status === 401) return t("common.http401");
  if (item.status === 403) return t("common.http403");
  return t("common.httpFail", { status: item.status || t("common.connectFailed") });
}

export function formatCheckDetail(item) {
  if (item.thrown || item.timedOut || (typeof item.status === "number" && (item.status === 0 || item.status >= 400))) {
    return formatProbeError(item);
  }
  if (item.kind === "health") return t("acp.healthOk", { version: item.version ?? "?" });
  if (item.kind === "models") return t("acp.modelsOk", { count: item.modelsCount ?? 0 });
  if (item.kind === "acp") {
    if (item.ok && item.policy) return t("acp.probeOk", { strategy: strategyShort(item.policy) });
    return t(ACP_REASON_KEYS.get(item.reason) ?? "acp.unroutable");
  }
  return String(item.detail ?? "");
}

const AGENT_NAME = "antigravity-pool";
const SAMPLE_MODEL = "gemini-4-neon";

function gatewayBaseUrl() {
  if (typeof location !== "undefined" && /^https?:$/.test(location.protocol) && location.origin) {
    return location.origin;
  }
  return "http://127.0.0.1:2466";
}

function opencodeSnippet(baseUrl) {
  return `{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "agy": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "AGY Gateway",
      "options": {
        "baseURL": "${baseUrl}/v1",
        "apiKey": "agy-local"
      },
      "models": {
        "${SAMPLE_MODEL}": { "name": "Gemini 4 Neon" }
      }
    }
  }
}`;
}

function pythonSnippet(baseUrl) {
  return `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}/v1",
    api_key="agy-local",
)
res = client.chat.completions.create(
    model="${SAMPLE_MODEL}",
    messages=[{"role": "user", "content": "${t("clients.samplePrompt")}"}],
)
print(res.choices[0].message.content)`;
}

function curlSnippet(baseUrl) {
  return `curl ${baseUrl}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer agy-local" \\
  -d '{
    "model": "${SAMPLE_MODEL}",
    "messages": [{"role": "user", "content": "${t("clients.samplePrompt")}"}]
  }'`;
}

function buildCopyField(label, value) {
  return h(
    "div",
    {},
    h("span", { class: "field-label", text: label }),
    h(
      "div",
      { class: "field-row" },
      h("div", { class: "ro-field", title: value, text: value }),
      copyButton({ label: t("common.copy"), getText: value, className: "copy-btn" }),
    ),
  );
}

function buildCodeBlock(label, code, tools = null) {
  return h(
    "div",
    { class: "code-block" },
    h(
      "div",
      { class: "code-block__head" },
      h("span", { class: "code-block__label", text: label }),
      h("div", { class: "code-block__tools" }, tools, copyButton({ label: t("common.copy"), getText: code, className: "code-copy" })),
    ),
    h("pre", { class: "code-block__body", tabindex: "0", text: code }),
  );
}

function resolveAuthPill() {
  if (store.authRequired === true) {
    return pill("warn", t("clients.auth401"));
  }
  if (store.accessForbidden === true) {
    return pill("danger", t("clients.auth403"));
  }
  if (store.overview?.authEnabled === true) {
    return pill("ok", t("clients.authEnabled"));
  }
  if (store.overview?.authEnabled === false) {
    return pill("pause", t("clients.authLocal"));
  }
  return pill("wait", t("clients.authUnknown"));
}

function buildEndpointTesterCard(baseUrl) {
  const authPill = resolveAuthPill();
  const testState = store.apiTest ?? { state: "idle", ranAt: null, checks: [] };
  const testBtn = makeButton({
    variant: "primary",
    iconName: "activity",
    label: t("clients.testBtn"),
    onClick: () => actions.runApiConnectionTest(),
    className: "tester-btn",
  });
  if (testState.state === "running") {
    setBusy(testBtn, true, t("clients.testingBtn"), "activity", t("clients.testBtn"));
  }
  const models = Array.isArray(store.models) ? store.models : [];
  const modelChips = models.length > 0
    ? h("div", { class: "model-chips" }, models.map((m) => h("span", { class: "chip chip--model mono", text: m.id })))
    : h("span", { class: "field-label", text: t("clients.modelsLoading") });

  const results = h("div", { class: "tester-results", role: "status", "aria-live": "polite" });
  if (testState.checks.length > 0) {
    const list = h(
      "ul",
      { class: "check-list" },
      testState.checks.map((item) =>
        h(
          "li",
          { class: "check-item" },
          h(
            "div",
            { class: "check-item__main" },
            pill(item.ok ? "ok" : "danger", item.ok ? t("clients.pass") : t("clients.fail")),
            h("span", { class: "check-item__label mono", text: formatCheckLabel(item) }),
            h("span", { class: "check-item__detail", text: formatCheckDetail(item) }),
          ),
          h("span", { class: "check-item__latency mono", text: formatLatency(item.latencyMs) }),
        ),
      ),
    );
    results.append(list);
    if (testState.ranAt) {
      results.append(h("div", { class: "tester-time mono", text: t("clients.lastCheck", { time: formatClock(testState.ranAt) }) }));
    }
  }

  return h(
    "article",
    { class: "client-card client-card--wide tester-card" },
    h(
      "div",
      { class: "client-card__head" },
      h("div", { class: "tester-card__title-group" }, h("h3", { class: "client-card__title", text: t("clients.testerTitle") }), authPill),
      testBtn,
    ),
    h("p", { class: "client-card__desc", text: t("clients.testerDesc") }),
    h(
      "div",
      { class: "tester-grid" },
      buildCopyField(t("clients.baseUrlLabel"), `${baseUrl}/v1`),
      h("div", {}, h("span", { class: "field-label", text: t("clients.modelsLabel", { count: models.length }) }), modelChips),
    ),
    results,
  );
}

function buildOpenCodeCard(baseUrl) {
  const card = h(
    "article",
    { class: "client-card" },
    h("div", { class: "client-card__head" }, h("h3", { class: "client-card__title", text: "OpenCode" })),
    h("p", { class: "client-card__desc", text: t("clients.opencodeDesc") }),
  );
  const content = h("div", { class: "client-card__content" }, buildCopyField(t("clients.baseUrlShort"), `${baseUrl}/v1`));
  content.append(buildCodeBlock("opencode.json", opencodeSnippet(baseUrl)));
  card.append(content);
  return card;
}

const PASEO_VIEW = {
  ready: { pill: "ok", labelKey: "clients.paseoReadyLabel", textKey: "clients.paseoReady", actionKey: null },
  loading: { pill: "wait", labelKey: "chrome.checking", textKey: "clients.paseoLoading", actionKey: null },
  no_accounts: { pill: "warn", labelKey: "clients.paseoNoAccountsLabel", textKey: "clients.paseoNoAccounts", actionKey: "clients.recheckStatus" },
  busy: { pill: "warn", labelKey: "clients.paseoBusyLabel", textKey: "clients.paseoBusy", actionKey: "clients.recheckStatus" },
  auth_required: { pill: "warn", labelKey: "clients.paseoAuthLabel", textKey: "clients.paseoAuth", actionKey: "clients.recheck" },
  forbidden: { pill: "danger", labelKey: "clients.paseoForbiddenLabel", textKey: "clients.paseoForbidden", actionKey: "clients.recheck" },
  error: { pill: "danger", labelKey: "clients.paseoErrorLabel", textKey: "clients.paseoError", actionKey: "clients.recheck" },
};

function buildPaseoCard() {
  const stateKey = store.paseo?.state ?? "loading";
  const view = PASEO_VIEW[stateKey] ?? PASEO_VIEW.loading;
  const card = h(
    "article",
    { class: "client-card" },
    h("div", { class: "client-card__head" }, h("h3", { class: "client-card__title", text: t("clients.paseoTitle") }), pill(view.pill, t(view.labelKey))),
    h("p", { class: "client-card__desc", text: t("clients.paseoDesc") }),
  );
  const content = h("div", { class: "client-card__content" }, buildCopyField(t("clients.agentName"), AGENT_NAME));
  const status = h("div", { class: "paseo-status" }, h("div", { text: t(view.textKey) }));
  if (view.actionKey) {
    status.append(h("button", { type: "button", class: "btn btn--secondary paseo-status__action", text: t(view.actionKey), onClick: () => actions.checkPaseo() }));
  }
  content.append(status);
  card.append(content);
  return card;
}

function buildSdkCard(baseUrl) {
  const lang = store.clientLang === "curl" ? "curl" : "python";
  const snippet = lang === "curl" ? curlSnippet(baseUrl) : pythonSnippet(baseUrl);
  const langSwitch = h("div", { class: "lang-switch", role: "group", "aria-label": t("clients.sdkSwitchAria") });
  for (const option of [
    { key: "python", label: "Python" },
    { key: "curl", label: "curl" },
  ]) {
    langSwitch.append(
      h("button", {
        type: "button",
        class: "lang-btn",
        "aria-pressed": lang === option.key ? "true" : "false",
        text: option.label,
        onClick: () => {
          if (store.clientLang !== option.key) {
            store.clientLang = option.key;
            actions.renderClients();
          }
        },
      }),
    );
  }
  const card = h(
    "article",
    { class: "client-card client-card--wide" },
    h("div", { class: "client-card__head" }, h("h3", { class: "client-card__title", text: t("clients.sdkTitle") })),
    h("p", { class: "client-card__desc", text: t("clients.sdkDesc") }),
  );
  card.append(h("div", { class: "client-card__content" }, buildCodeBlock(lang === "curl" ? "curl" : "Python", snippet, langSwitch)));
  return card;
}

export function renderClients() {
  const slot = document.getElementById("clients-slot");
  if (!slot) return;
  const baseUrl = gatewayBaseUrl();
  const grid = h("div", { class: "client-grid" }, buildEndpointTesterCard(baseUrl), buildOpenCodeCard(baseUrl), buildPaseoCard(), buildSdkCard(baseUrl));
  clear(slot, grid);
}
