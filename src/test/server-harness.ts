import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareIsolatedHome } from "../cli/isolated-home.js";
import { parseUsageJson } from "../core/quota.js";
import type { Account, AccountStatus, CreateAccountInput } from "../core/types.js";
import { createGateway, type Gateway } from "../server/app.js";
import {
  installFakeAgy,
  REAL_USAGE_PAYLOAD,
  successStreamEvents,
  type FakeAgyCall,
  type FakeAgyConfig,
  type FakeAgyFixture,
  type FakeHomeBehavior,
} from "./fakes.js";

export interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly body: unknown;
}

export interface HttpOptions {
  readonly method?: string;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface TestHarness {
  readonly root: string;
  readonly hostHome: string;
  readonly gatewayHome: string;
  readonly accountsRoot: string;
  readonly fake: FakeAgyFixture;
  readonly gateway: Gateway;
  readonly baseUrl: string;
  http(path: string, options?: HttpOptions): Promise<HttpResult>;
  configure(homes: Readonly<Record<string, FakeHomeBehavior>>, defaultBehavior?: FakeHomeBehavior): void;
  printCalls(): FakeAgyCall[];
  close(): Promise<void>;
}

export function projectWebDirectory(): string {
  return fileURLToPath(new URL("../../web/", import.meta.url));
}

function parseBody(text: string): unknown {
  if (text.length === 0) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export async function httpRequest(baseUrl: string, path: string, options: HttpOptions = {}): Promise<HttpResult> {
  const headers = new Headers(options.headers ?? {});
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers,
    body,
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: parseBody(text) };
}

export function defaultFakeBehavior(): FakeHomeBehavior {
  return { autoAuth: true, print: { events: successStreamEvents(["default response"]) } };
}

export function createFakeConfig(
  logFile: string,
  homes: Readonly<Record<string, FakeHomeBehavior>>,
  defaultBehavior: FakeHomeBehavior = defaultFakeBehavior(),
): FakeAgyConfig {
  return { logFile, usagePayload: REAL_USAGE_PAYLOAD, default: defaultBehavior, homes };
}

export function makeCreateAccountInput(input: {
  readonly id: string;
  readonly alias: string;
  readonly homePath: string;
  readonly mode?: "host" | "isolated";
  readonly status?: AccountStatus;
  readonly createdAt?: string;
}): CreateAccountInput {
  return {
    id: input.id,
    alias: input.alias,
    mode: input.mode ?? "isolated",
    homePath: input.homePath,
    proxyUrl: null,
    status: input.status ?? "ok",
    statusReason: null,
    quota: null,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

export function seedAccount(harness: TestHarness, alias: string, id: string = `acc-${alias}`): { readonly account: Account; readonly homePath: string } {
  const targetHome = join(harness.accountsRoot, alias);
  const prepared = prepareIsolatedHome(targetHome, { accountsRoot: harness.accountsRoot, hostHome: harness.hostHome });
  if (!prepared.ok) {
    throw new Error(prepared.error);
  }
  const nowMs = Date.now();
  const parsed = parseUsageJson(JSON.stringify(REAL_USAGE_PAYLOAD), nowMs);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  // Keep reset timestamps relative to the test run so retryAfterMs assertions never decay.
  const base = parsed.snapshot;
  const quota = {
    ...base,
    gemini5h: { ...base.gemini5h, resetAt: new Date(nowMs + 2 * 60 * 60 * 1000).toISOString() },
    geminiWeekly: { ...base.geminiWeekly, resetAt: new Date(nowMs + 5 * 60 * 60 * 1000).toISOString() },
    thirdPartyWeekly: { ...base.thirdPartyWeekly, resetAt: new Date(nowMs + 4 * 24 * 60 * 60 * 1000).toISOString() },
  };
  const account = harness.gateway.context.store.addAccount({
    id,
    alias,
    mode: "isolated",
    homePath: prepared.homePath,
    proxyUrl: null,
    status: "ok",
    statusReason: null,
    quota,
    createdAt: new Date(nowMs).toISOString(),
  });
  return { account, homePath: prepared.homePath };
}

export async function createTestHarness(
  options: {
    readonly seedDefaultAccounts?: boolean;
    readonly printTimeoutMs?: number;
    readonly streamIdleTimeoutMs?: number;
    readonly watchdogTickMs?: number;
    readonly allowNonLoopback?: boolean;
    readonly authToken?: string;
    readonly clock?: () => number;
  } = {},
): Promise<TestHarness> {
  const root = mkdtempSync(join(tmpdir(), "agy-gateway-test-"));
  const hostHome = join(root, "host-home");
  mkdirSync(hostHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(hostHome, "host-marker.txt"), "host content stays\n");
  mkdirSync(join(hostHome, ".gemini", "config", "rules"), { recursive: true, mode: 0o700 });
  mkdirSync(join(hostHome, ".gemini", "antigravity-cli", "skills"), { recursive: true, mode: 0o700 });
  writeFileSync(join(hostHome, ".gemini", "installation_id"), "host-installation-id-must-not-be-shared\n");
  const gatewayHome = join(root, "gateway");
  const accountsRoot = join(gatewayHome, "accounts");
  const fake = installFakeAgy(root);
  fake.writeConfig(createFakeConfig(fake.logPath, {}));
  const gateway = createGateway({
    port: 0,
    host: "127.0.0.1",
    allowNonLoopback: options.allowNonLoopback,
    authToken: options.authToken,
    hostHome,
    gatewayHome,
    accountsRoot,
    dbPath: join(gatewayHome, "state.db"),
    webDir: projectWebDirectory(),
    agyBin: fake.scriptPath,
    baseEnv: fake.env,
    printTimeoutMs: options.printTimeoutMs ?? 5000,
    streamIdleTimeoutMs: options.streamIdleTimeoutMs,
    watchdogTickMs: options.watchdogTickMs,
    loginUrlWaitMs: 3000,
    loginTotalTimeoutMs: 10_000,
    startPoller: false,
    clock: options.clock,
  });
  const address = await gateway.listen();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const harness: TestHarness = {
    root,
    hostHome,
    gatewayHome,
    accountsRoot,
    fake,
    gateway,
    baseUrl,
    http: (path, requestOptions) => httpRequest(baseUrl, path, requestOptions),
    configure(homes, defaultBehavior = defaultFakeBehavior()): void {
      fake.writeConfig(createFakeConfig(fake.logPath, homes, defaultBehavior));
    },
    printCalls(): FakeAgyCall[] {
      return fake.readCalls().filter((call) => call.args.includes("--output-format") && call.args.includes("stream-json"));
    },
    async close(): Promise<void> {
      await gateway.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  if (options.seedDefaultAccounts !== false) {
    seedAccount(harness, "alpha");
    seedAccount(harness, "beta");
  }
  return harness;
}
