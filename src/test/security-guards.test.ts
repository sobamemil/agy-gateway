import assert from "node:assert/strict";
import { request as rawHttpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { after, test } from "node:test";
import { hostHeaderName, isLoopbackHost, validateBindHost } from "../server/bind.js";
import { createTestHarness } from "./server-harness.js";

interface RawResponse {
  readonly status: number;
  readonly body: string;
}

interface RawRequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string | number>>;
  readonly body?: string;
}

const harnessPromise = createTestHarness();

after(async () => {
  await (await harnessPromise).close();
});

function harnessPort(baseUrl: string): number {
  return Number(new URL(baseUrl).port);
}

function sendRaw(port: number, path: string, options: RawRequestOptions = {}): Promise<RawResponse> {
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

function sendRawSocket(port: number, payload: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1", () => {
      socket.write(payload);
    });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(data);
    });
  });
}

function parseJson(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function errorCode(body: Record<string, unknown>): unknown {
  const error = body.error;
  return typeof error === "object" && error !== null ? (error as Record<string, unknown>).code : undefined;
}

test("bind guards: isLoopbackHost, hostHeaderName, and validateBindHost allow loopback and deny remote hosts", () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "LOCALHOST", "[::1]", "::1"]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ["0.0.0.0", "10.0.0.5", "192.168.1.2", "example.com", "127.999.0.1", "127.0.0.1.evil.com", ""]) {
    assert.equal(isLoopbackHost(host), false, host);
  }
  assert.equal(hostHeaderName("127.0.0.1:2466"), "127.0.0.1");
  assert.equal(hostHeaderName("localhost:2466"), "localhost");
  assert.equal(hostHeaderName("[::1]:2466"), "::1");
  assert.equal(hostHeaderName("evil.example.com:80"), "evil.example.com");
  assert.equal(hostHeaderName("127.0.0.1:bad"), null);
  assert.equal(hostHeaderName(""), null);
  assert.equal(validateBindHost("127.0.0.1", false).ok, true);
  assert.equal(validateBindHost("localhost", false).ok, true);
  assert.equal(validateBindHost("0.0.0.0", false).ok, false);
  assert.equal(validateBindHost("192.168.0.10", false).ok, false);
  assert.equal(validateBindHost("   ", false).ok, false);
  assert.equal(validateBindHost("0.0.0.0", true).ok, false, "non-loopback requires an auth token");
  assert.equal(validateBindHost("0.0.0.0", true, "   ").ok, false);
  assert.equal(validateBindHost("0.0.0.0", true, "secret-token").ok, true);
});

test("HTTP loopback guard: Host and Origin must be loopback unless allowNonLoopback is enabled", async () => {
  const harness = await harnessPromise;
  const port = harnessPort(harness.baseUrl);

  const ipv4Host = await sendRaw(port, "/health", { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(ipv4Host.status, 200);
  const localhostHost = await sendRaw(port, "/health", { headers: { host: `localhost:${port}` } });
  assert.equal(localhostHost.status, 200);
  const ipv6Host = await sendRaw(port, "/health", { headers: { host: `[::1]:${port}` } });
  assert.equal(ipv6Host.status, 200);

  for (const host of [`evil.example.com:${port}`, `10.0.0.5:${port}`, `127.0.0.1.evil.com:${port}`]) {
    const rejected = await sendRaw(port, "/health", { headers: { host } });
    assert.equal(rejected.status, 403, host);
    assert.equal(errorCode(parseJson(rejected.body)), "forbidden_host", host);
  }

  const missingHost = await sendRawSocket(port, "GET /health HTTP/1.0\r\n\r\n");
  assert.match(missingHost, /^HTTP\/1\.1 403/u);
  assert.match(missingHost, /forbidden_host/u);

  const evilOrigin = await sendRaw(port, "/health", {
    headers: { host: `127.0.0.1:${port}`, origin: "http://evil.example.com" },
  });
  assert.equal(evilOrigin.status, 403);
  assert.equal(errorCode(parseJson(evilOrigin.body)), "forbidden_origin");

  const invalidOrigin = await sendRaw(port, "/health", {
    headers: { host: `127.0.0.1:${port}`, origin: "not a url" },
  });
  assert.equal(invalidOrigin.status, 403);
  assert.equal(errorCode(parseJson(invalidOrigin.body)), "forbidden_origin");

  const loopbackOrigin = await sendRaw(port, "/health", {
    headers: { host: `127.0.0.1:${port}`, origin: `http://localhost:${port}` },
  });
  assert.equal(loopbackOrigin.status, 200);

  const cliNoOrigin = await sendRaw(port, "/health", { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(cliNoOrigin.status, 200);
});

test("HTTP Content-Type guard: state-mutating routes reject non-JSON bodies with 415 and allow JSON or empty POSTs", async () => {
  const harness = await harnessPromise;
  const port = harnessPort(harness.baseUrl);
  const host = `127.0.0.1:${port}`;

  const textPlainApi = await sendRaw(port, "/api/accounts/refresh-all", {
    method: "POST",
    headers: { host, "content-type": "text/plain" },
    body: "{}",
  });
  assert.equal(textPlainApi.status, 415);
  assert.equal(errorCode(parseJson(textPlainApi.body)), "unsupported_media_type");

  const formApi = await sendRaw(port, "/api/settings", {
    method: "PATCH",
    headers: { host, "content-type": "application/x-www-form-urlencoded" },
    body: "reservePct=10",
  });
  assert.equal(formApi.status, 415);

  const textPlainOpenAi = await sendRaw(port, "/v1/chat/completions", {
    method: "POST",
    headers: { host, "content-type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(textPlainOpenAi.status, 415);

  const jsonApi = await sendRaw(port, "/api/accounts/refresh-all", {
    method: "POST",
    headers: { host, "content-type": "application/json; charset=utf-8" },
    body: "{}",
  });
  assert.equal(jsonApi.status, 200);

  const emptyNoType = await sendRaw(port, "/api/accounts/refresh-all", { method: "POST", headers: { host } });
  assert.equal(emptyNoType.status, 200);

  const emptyWithType = await sendRaw(port, "/api/accounts/refresh-all", {
    method: "POST",
    headers: { host, "content-type": "text/plain", "content-length": 0 },
  });
  assert.equal(emptyWithType.status, 200);
});

test("decorateAccount and router select mask proxy credentials while store keeps raw proxyUrl", async () => {
  const harness = await harnessPromise;
  const rawProxy = "http://alice:supersecret@10.0.0.8:8080";
  const maskedProxy = "http://[REDACTED]@10.0.0.8:8080/";
  const patched = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { proxyUrl: rawProxy } });
  assert.equal(patched.status, 200);
  const patchedBody = patched.body as {
    account: { proxyUrl: string | null; hasProxyAuth: boolean };
  };
  assert.equal(patchedBody.account.proxyUrl, maskedProxy);
  assert.equal(patchedBody.account.hasProxyAuth, true);
  assert.equal(JSON.stringify(patched.body).includes("supersecret"), false);
  assert.equal(JSON.stringify(patched.body).includes("alice"), false);

  const list = await harness.http("/api/accounts");
  assert.equal(list.status, 200);
  assert.equal(list.text.includes("supersecret"), false);
  assert.equal(list.text.includes("alice"), false);

  const item = await harness.http("/api/accounts/acc-alpha");
  assert.equal(item.status, 200);
  assert.equal(item.text.includes("supersecret"), false);

  const aliasOnly = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { alias: "alpha-renamed" } });
  assert.equal(aliasOnly.status, 200);
  assert.equal((aliasOnly.body as { account: { proxyUrl: string | null } }).account.proxyUrl, maskedProxy);
  const stored = harness.gateway.context.store.getAccount("acc-alpha");
  assert.equal(stored?.proxyUrl, `${rawProxy}/`);
  assert.equal(stored?.proxyUrl?.includes("supersecret"), true);

  const selected = await harness.http("/api/router/select?interface=acp&bucket=gemini");
  assert.equal(selected.status, 200);
  const selection = selected.body as { ok: boolean; account: { proxyUrl: string | null } };
  assert.equal(selection.ok, true);
  assert.equal(selection.account.proxyUrl, maskedProxy);
  assert.equal(selected.text.includes("supersecret"), false, "router select must never leak proxy passwords");
  assert.equal(selected.text.includes("alice"), false, "router select must never leak proxy usernames");

  const restored = await harness.http("/api/accounts/acc-alpha", {
    method: "PATCH",
    body: { alias: "alpha", proxyUrl: null },
  });
  assert.equal(restored.status, 200);
  assert.equal((restored.body as { account: { proxyUrl: string | null } }).account.proxyUrl, null);
});
