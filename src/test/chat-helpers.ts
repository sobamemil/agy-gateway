import assert from "node:assert/strict";
import type { TestHarness } from "./server-harness.js";

export interface AccountBody {
  readonly ok: boolean;
  readonly account: {
    readonly id: string;
    readonly alias: string;
    readonly status: string;
    readonly statusReason: string | null;
    readonly mode: string;
    readonly homePath: string;
    readonly proxyUrl: string | null;
    readonly cooling: boolean;
    readonly cooldownUntil: string | null;
    readonly lastError: string | null;
    readonly activeConcurrency: number;
    readonly quota: unknown;
    readonly lastRefreshAt: string | null;
    readonly effectiveRemaining: { readonly gemini: number | null; readonly thirdParty: number | null };
  };
}

export interface LogEntry {
  readonly requestId: string;
  readonly status: string;
  readonly model: string | null;
  readonly bucket: string | null;
  readonly accountId: string | null;
  readonly accountAlias: string | null;
  readonly httpStatus: number | null;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheReused: boolean;
  readonly failoverAttempts: number;
  readonly attemptErrors: readonly { readonly accountId: string; readonly accountAlias: string; readonly kind: string; readonly message: string }[];
  readonly error: string | null;
}

export interface Completion {
  readonly id: string;
  readonly object: string;
  readonly model: string;
  readonly choices: readonly { readonly finish_reason: string; readonly message: { readonly role: string; readonly content: string } }[];
  readonly usage: {
    readonly prompt_tokens: number;
    readonly completion_tokens: number;
    readonly total_tokens: number;
    readonly prompt_tokens_details: { readonly cached_tokens: number };
    readonly completion_tokens_details: { readonly reasoning_tokens: number };
  };
}

export interface Chunk {
  readonly id: string;
  readonly object: string;
  readonly choices: readonly { readonly delta: { readonly role?: string; readonly content?: string }; readonly finish_reason: string | null }[];
  readonly usage?: { readonly prompt_tokens: number; readonly completion_tokens: number; readonly total_tokens: number };
}

export interface ErrorEntry {
  readonly error: { readonly message: string; readonly type: string; readonly code: string };
}

export interface ParsedSse {
  readonly items: readonly unknown[];
  readonly done: boolean;
}

export function parseSse(text: string): ParsedSse {
  const items: unknown[] = [];
  let done = false;
  for (const block of text.split("\n\n").map((part) => part.trim()).filter((part) => part.length > 0)) {
    const line = block.split("\n").find((candidate) => candidate.startsWith("data: "));
    assert.notEqual(line, undefined, `SSE block without data line: ${block}`);
    const payload = (line as string).slice("data: ".length);
    if (payload === "[DONE]") {
      done = true;
      continue;
    }
    items.push(JSON.parse(payload) as unknown);
  }
  return { items, done };
}

export function chunkText(items: readonly unknown[]): string {
  return items
    .filter((item): item is Chunk => typeof item === "object" && item !== null && "choices" in item)
    .map((chunk) => chunk.choices[0]?.delta.content ?? "")
    .join("");
}

export function lastPrintCall(harness: TestHarness) {
  const calls = harness.printCalls();
  assert.equal(calls.length > 0, true, "expected at least one print invocation");
  return calls[calls.length - 1];
}

export function argValue(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  assert.equal(index >= 0 && index + 1 < args.length, true, `missing ${flag} in ${args.join(" ")}`);
  return args[index + 1];
}

export async function latestLog(harness: TestHarness): Promise<LogEntry> {
  const response = await harness.http("/api/logs?limit=5");
  assert.equal(response.status, 200);
  const logs = (response.body as { logs: LogEntry[] }).logs;
  assert.equal(logs.length > 0, true);
  return logs[0];
}

export async function setAlphaStatus(harness: TestHarness, status: "ok"): Promise<AccountBody["account"]> {
  const response = await harness.http("/api/accounts/acc-alpha", { method: "PATCH", body: { status } });
  assert.equal(response.status, 200);
  const account = (response.body as AccountBody).account;
  assert.equal(account.cooling, false);
  assert.equal(account.status, "ok");
  return account;
}
