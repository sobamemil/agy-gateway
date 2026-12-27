import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as rawHttpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { maskProxyUrl, redactSecrets } from "../core/redact.js";
import { validateProxyUrl } from "../core/settings.js";
import { createGateway } from "../server/app.js";
import { createTestHarness } from "./server-harness.js";

interface RawResponse {
  readonly status: number;
  readonly body: string;
}

function sendRaw(
  port: number,
  path: string,
  options: { readonly method?: string; readonly headers?: Readonly<Record<string, string | number>>; readonly body?: string },
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const headers: Record<string, string | number> = { ...(options.headers ?? {}) };
    if (options.body !== undefined && headers["content-length"] === undefined) {
      headers["content-length"] = Buffer.byteLength(options.body);
    }
    const req = rawHttpRequest(
      { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

test("B10: state-mutating requests with a body and missing Content-Type are rejected with 415", async () => {
  const harness = await createTestHarness();
  try {
    const port = Number(new URL(harness.baseUrl).port);
    const apiNoType = await sendRaw(port, "/api/accounts/refresh-all", {
      method: "POST",
      headers: { host: `127.0.0.1:${port}` },
      body: "{}",
    });
    assert.equal(apiNoType.status, 415);
    assert.equal((JSON.parse(apiNoType.body) as { error: { code: string } }).error.code, "unsupported_media_type");
    const openAiNoType = await sendRaw(port, "/v1/chat/completions", {
      method: "POST",
      headers: { host: `127.0.0.1:${port}` },
      body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(openAiNoType.status, 415);
    const apiJson = await sendRaw(port, "/api/accounts/refresh-all", {
      method: "POST",
      headers: { host: `127.0.0.1:${port}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(apiJson.status, 200);
  } finally {
    await harness.close();
  }
});

test("B10: allowNonLoopback fails closed without a token and enforces constant-time Bearer auth", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-auth-"));
  try {
    assert.throws(
      () => createGateway({ host: "0.0.0.0", allowNonLoopback: true, gatewayHome: join(root, "gateway") }),
      /AGY_GATEWAY_AUTH_TOKEN/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const token = "top-secret-token-value";
  const harness = await createTestHarness({ allowNonLoopback: true, authToken: token });
  try {
    const unauthorized = await harness.http("/api/overview");
    assert.equal(unauthorized.status, 401);
    assert.equal((unauthorized.body as { error: { code: string } }).error.code, "unauthorized");
    const wrong = await harness.http("/api/overview", { headers: { authorization: "Bearer wrong-token" } });
    assert.equal(wrong.status, 401);
    const nonBearer = await harness.http("/v1/models", { headers: { authorization: `Basic ${token}` } });
    assert.equal(nonBearer.status, 401);
    const openAiWithout = await harness.http("/v1/models");
    assert.equal(openAiWithout.status, 401);
    const overview = await harness.http("/api/overview", { headers: { authorization: `Bearer ${token}` } });
    assert.equal(overview.status, 200);
    const models = await harness.http("/v1/models", { headers: { authorization: `Bearer ${token}` } });
    assert.equal(models.status, 200);
    const health = await harness.http("/health");
    assert.equal(health.status, 200);
  } finally {
    await harness.close();
  }
});

test("B11: opaque JSON/key-value secrets redact regardless of key prefix", () => {
  const cases: readonly (readonly [string, string])[] = [
    ['{"api_key":"opaque-value-1"}', "opaque-value-1"],
    ['{"apiKey":"opaque-value-2"}', "opaque-value-2"],
    ['{"x_secret":"opaque-value-3"}', "opaque-value-3"],
    ['{"password":"opaque-value-4"}', "opaque-value-4"],
    ['{"access_token":"opaque-value-5"}', "opaque-value-5"],
    ['{"refresh_token":"opaque-value-6"}', "opaque-value-6"],
    ['{"my_token":"opaque-value-7"}', "opaque-value-7"],
    ['{"authorization":"opaque-value-8"}', "opaque-value-8"],
    ["my_secret=opaque-value-9", "opaque-value-9"],
    ["x-api-key: opaque-value-10", "opaque-value-10"],
    ["prefix_token: opaque-value-11", "opaque-value-11"],
  ];
  for (const [raw, secret] of cases) {
    const redacted = redactSecrets(raw);
    assert.equal(redacted.includes(secret), false, `leaked ${secret} from ${raw}`);
    assert.equal(redacted.includes("[REDACTED]"), true, `missing redaction for ${raw}`);
  }
});

test("B11: proxy URLs reject query/hash and maskProxyUrl strips them defensively", async () => {
  assert.equal(validateProxyUrl("http://127.0.0.1:8080").ok, true);
  assert.equal(validateProxyUrl("http://127.0.0.1:8080/?token=abc").ok, false);
  assert.equal(validateProxyUrl("http://user:pass@host:8080#frag").ok, false);
  assert.equal(validateProxyUrl("socks5h://user:pass@host:1080?x=1").ok, false);
  assert.equal(
    maskProxyUrl("http://alice:supersecret@10.0.0.8:8080/path?api_key=abc#frag"),
    "http://[REDACTED]@10.0.0.8:8080/path",
  );
  const harness = await createTestHarness();
  try {
    const patched = await harness.http("/api/accounts/acc-alpha", {
      method: "PATCH",
      body: { proxyUrl: "http://alice:supersecret@10.0.0.8:8080/?api_key=abc" },
    });
    assert.equal(patched.status, 400);
    assert.equal((patched.body as { code: string }).code, "invalid_proxy");
    assert.equal((patched.body as { error: string }).error.includes("supersecret"), false);
  } finally {
    await harness.close();
  }
});
