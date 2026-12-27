import { h, clear, pill } from "./dom.js";
import { copyButton } from "./copy.js";
import { store, actions } from "./state.js";

const AGENT_NAME = "antigravity-pool";
const SAMPLE_MODEL = "gemini-2.5-pro";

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
        "${SAMPLE_MODEL}": { "name": "Gemini 2.5 Pro" }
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
    messages=[{"role": "user", "content": "안녕하세요"}],
)
print(res.choices[0].message.content)`;
}

function curlSnippet(baseUrl) {
  return `curl ${baseUrl}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer agy-local" \\
  -d '{
    "model": "${SAMPLE_MODEL}",
    "messages": [{"role": "user", "content": "안녕하세요"}]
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
      copyButton({ label: "복사", getText: value, className: "copy-btn" }),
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
      h("div", { class: "code-block__tools" }, tools, copyButton({ label: "복사", getText: code, className: "code-copy" })),
    ),
    h("pre", { class: "code-block__body", tabindex: "0", text: code }),
  );
}

function buildOpenCodeCard(baseUrl) {
  const card = h(
    "article",
    { class: "client-card" },
    h("div", { class: "client-card__head" }, h("h3", { class: "client-card__title", text: "OpenCode" })),
    h("p", { class: "client-card__desc", text: "OpenAI 호환 사용자 지정 공급자로 등록해 이 게이트웨이를 사용합니다." }),
  );
  const content = h("div", { class: "client-card__content" }, buildCopyField("기본 URL", `${baseUrl}/v1`));
  content.append(buildCodeBlock("opencode.json", opencodeSnippet(baseUrl)));
  card.append(content);
  return card;
}

const PASEO_VIEW = {
  ready: { pill: "ok", label: "연결됨", text: "Paseo ACP에서 antigravity-pool을 사용할 수 있습니다.", action: null },
  loading: { pill: "wait", label: "확인 중", text: "Paseo ACP 상태를 확인하는 중입니다.", action: null },
  needs_setup: {
    pill: "warn",
    label: "설정 필요",
    text: "Paseo에 antigravity-pool ACP 에이전트가 아직 등록되지 않았습니다. Paseo의 에이전트 설정에서 추가한 뒤 다시 확인하세요.",
    action: "상태 다시 확인",
  },
  error: {
    pill: "danger",
    label: "확인 불가",
    text: "Paseo ACP 상태를 확인하지 못했습니다. 게이트웨이가 실행 중인지 확인한 뒤 다시 시도하세요.",
    action: "다시 확인",
  },
};

function buildPaseoCard() {
  const stateKey = store.paseo?.state ?? "loading";
  const view = PASEO_VIEW[stateKey] ?? PASEO_VIEW.loading;
  const card = h(
    "article",
    { class: "client-card" },
    h("div", { class: "client-card__head" }, h("h3", { class: "client-card__title", text: "Paseo ACP" }), pill(view.pill, view.label)),
    h("p", { class: "client-card__desc", text: "Paseo에서 antigravity-pool 에이전트로 이 게이트웨이를 사용합니다." }),
  );
  const content = h("div", { class: "client-card__content" }, buildCopyField("에이전트 이름", AGENT_NAME));
  const status = h("div", { class: "paseo-status" }, h("div", { text: view.text }));
  if (view.action) {
    const action = h("button", { type: "button", class: "btn btn--secondary paseo-status__action", text: view.action, onClick: () => actions.checkPaseo() });
    status.append(action);
  }
  content.append(status);
  card.append(content);
  return card;
}

function buildSdkCard(baseUrl) {
  const lang = store.clientLang === "curl" ? "curl" : "python";
  const snippet = lang === "curl" ? curlSnippet(baseUrl) : pythonSnippet(baseUrl);
  const langSwitch = h("div", { class: "lang-switch", role: "group", "aria-label": "SDK 언어 선택" });
  for (const option of [
    { key: "python", label: "Python" },
    { key: "curl", label: "curl" },
  ]) {
    const button = h("button", {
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
    });
    langSwitch.append(button);
  }
  const card = h(
    "article",
    { class: "client-card client-card--wide" },
    h("div", { class: "client-card__head" }, h("h3", { class: "client-card__title", text: "OpenAI SDK · Python / curl" })),
    h("p", { class: "client-card__desc", text: "같은 주소를 OpenAI 클라이언트의 base_url로 지정합니다. API 키는 예시 값을 그대로 사용합니다." }),
  );
  const content = h("div", { class: "client-card__content" });
  content.append(buildCodeBlock(lang === "curl" ? "curl" : "Python", snippet, langSwitch));
  card.append(content);
  return card;
}

export function renderClients() {
  const slot = document.getElementById("clients-slot");
  if (!slot) {
    return;
  }
  const baseUrl = gatewayBaseUrl();
  const grid = h("div", { class: "client-grid" }, buildOpenCodeCard(baseUrl), buildPaseoCard(), buildSdkCard(baseUrl));
  clear(slot, h("p", { class: "clients-intro", text: "클라이언트에 아래 주소를 복사해 붙여 넣으세요. 요청은 이 Mac 안에서만 처리됩니다." }), grid);
}
