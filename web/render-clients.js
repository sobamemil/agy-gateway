import { h, clear, pill, makeButton, setBusy } from "./dom.js";
import { copyButton } from "./copy.js";
import { store, actions } from "./state.js";
import { formatClock, formatLatency } from "./format.js";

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

function resolveAuthPill() {
  if (store.authRequired === true) {
    return pill("warn", "Bearer 인증 필요 (401)");
  }
  if (store.accessForbidden === true) {
    return pill("danger", "접근 거부 (403)");
  }
  if (store.overview?.authEnabled === true) {
    return pill("ok", "Bearer 인증 활성화");
  }
  if (store.overview?.authEnabled === false) {
    return pill("pause", "로컬 전용 · 토큰 미설정");
  }
  return pill("wait", "인증 상태 확인 불가");
}

function buildEndpointTesterCard(baseUrl) {
  const authPill = resolveAuthPill();
  const testState = store.apiTest ?? { state: "idle", ranAt: null, checks: [] };
  const testBtn = makeButton({
    variant: "primary",
    iconName: "activity",
    label: "연결 테스트",
    onClick: () => actions.runApiConnectionTest(),
    className: "tester-btn",
  });
  if (testState.state === "running") {
    setBusy(testBtn, true, "점검 중…", "activity", "연결 테스트");
  }
  const models = Array.isArray(store.models) ? store.models : [];
  const modelChips = models.length > 0
    ? h("div", { class: "model-chips" }, models.map((m) => h("span", { class: "chip chip--model mono", text: m.id })))
    : h("span", { class: "field-label", text: "활성 모델 목록을 불러오는 중입니다." });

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
            pill(item.ok ? "ok" : "danger", item.ok ? "통과" : "실패"),
            h("span", { class: "check-item__label mono", text: item.label }),
            h("span", { class: "check-item__detail", text: item.detail }),
          ),
          h("span", { class: "check-item__latency mono", text: formatLatency(item.latencyMs) }),
        ),
      ),
    );
    results.append(list);
    if (testState.ranAt) {
      results.append(h("div", { class: "tester-time mono", text: `최근 점검 ${formatClock(testState.ranAt)}` }));
    }
  }

  return h(
    "article",
    { class: "client-card client-card--wide tester-card" },
    h(
      "div",
      { class: "client-card__head" },
      h("div", { class: "tester-card__title-group" }, h("h3", { class: "client-card__title", text: "실시간 엔드포인트 · 연결 점검" }), authPill),
      testBtn,
    ),
    h("p", { class: "client-card__desc", text: "로컬 OpenAI 호환 엔드포인트와 모델 카탈로그, ACP 라우팅 응답 상태를 즉시 확인합니다." }),
    h(
      "div",
      { class: "tester-grid" },
      buildCopyField("OpenAI 호환 /v1 URL", `${baseUrl}/v1`),
      h("div", {}, h("span", { class: "field-label", text: `활성 모델 (${models.length})` }), modelChips),
    ),
    results,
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
  ready: { pill: "ok", label: "연결됨", text: "게이트웨이 ACP 라우터가 정상 응답하며 antigravity-pool에서 바로 사용할 수 있습니다.", action: null },
  loading: { pill: "wait", label: "확인 중", text: "Paseo ACP 상태를 확인하는 중입니다.", action: null },
  no_accounts: {
    pill: "warn",
    label: "계정 필요",
    text: "게이트웨이 ACP 라우터는 정상이나 등록된 계정이 없습니다. 대시보드에서 계정을 추가하세요.",
    action: "상태 다시 확인",
  },
  busy: {
    pill: "warn",
    label: "대기 중",
    text: "게이트웨이 ACP 라우터는 정상이나 현재 즉시 사용 가능한 계정이 없습니다. 계정 잔여량이나 쿨다운 상태를 확인하세요.",
    action: "상태 다시 확인",
  },
  auth_required: {
    pill: "warn",
    label: "인증 필요",
    text: "게이트웨이 Bearer 인증(401)이 필요합니다. 토큰 설정 후 다시 확인하세요.",
    action: "다시 확인",
  },
  forbidden: {
    pill: "danger",
    label: "접근 거부",
    text: "게이트웨이 접근이 거부되었습니다(403). Host 또는 Origin 설정을 확인하세요.",
    action: "다시 확인",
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
    status.append(h("button", { type: "button", class: "btn btn--secondary paseo-status__action", text: view.action, onClick: () => actions.checkPaseo() }));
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
    h("div", { class: "client-card__head" }, h("h3", { class: "client-card__title", text: "OpenAI SDK · Python / curl" })),
    h("p", { class: "client-card__desc", text: "같은 주소를 OpenAI 클라이언트의 base_url로 지정합니다. 로컬 전용 환경에서는 예시 키를 그대로 사용합니다." }),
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
