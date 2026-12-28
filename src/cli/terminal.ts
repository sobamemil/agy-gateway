import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readdirSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import {
  fetchAccounts, loadRawProxyUrl, postAcpEvent, resolveAcpSelection, resolveAuthToken, resolveDbPath,
  resolveGatewayBaseUrl, validateGatewayUrl,
} from "../acp/daemon-client.js";
import { redactAndTrim } from "../core/redact.js";
import { buildIsolatedEnv, resolveAgyBinary } from "./agy-env.js";
import { defaultAccountsRoot, diagnoseIsolatedHome, homeForLaunch, repairIsolatedHome } from "./isolated-home.js";
import { formatAccounts, parseAccounts, selectPin, terminalText, type TerminalOptions } from "./terminal-core.js";

function doctor(fix: boolean): number {
  const root = defaultAccountsRoot();
  for (const path of [dirname(root), root]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) {
      throw new Error("ISSUE accounts root and gateway home must be real directories.");
    }
    if (!info) {
      console.log("OK No isolated homes.");
      return 0;
    }
  }
  const entries = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() || entry.isSymbolicLink());
  if (!entries.length) {
    console.log("OK No isolated homes.");
  }
  const problems = entries.flatMap(entry => {
    const home = join(root, entry.name);
    const repaired = fix ? repairIsolatedHome(home) : undefined;
    const diagnosis = diagnoseIsolatedHome(home);
    const name = terminalText(entry.name);
    if (diagnosis.ok && repaired && !repaired.ok) {
      return [`ISSUE ${name} ${terminalText(repaired.error)}`];
    }
    if (diagnosis.ok) {
      console.log(`OK ${name}`);
    }
    return diagnosis.issues.map(issue => terminalText(`ISSUE ${name} ${issue.path}: ${issue.message}`));
  });
  for (const problem of problems) {
    console.log(problem);
  }
  return problems.length ? 1 : 0;
}

function connection(options: TerminalOptions) {
  const authentication = resolveAuthToken({ AGY_GATEWAY_AUTH_TOKEN: options.token ?? process.env.AGY_GATEWAY_AUTH_TOKEN });
  if (!authentication.ok) {
    throw new Error(authentication.error);
  }
  const url = resolveGatewayBaseUrl({ AGY_GATEWAY_URL: options.gatewayUrl ?? process.env.AGY_GATEWAY_URL });
  const target = validateGatewayUrl(url, authentication.token);
  if (!target.ok) {
    throw new Error(target.error);
  }
  return { target, token: authentication.token };
}

type Connection = ReturnType<typeof connection>;

async function chooseAccount(options: TerminalOptions, { target, token }: Connection, sessionId: string) {
  if (options.account !== undefined) {
    const accounts = parseAccounts(await fetchAccounts(target.baseUrl, token));
    return { account: selectPin(accounts, options.account), reason: "pinned" };
  }
  const selected = await resolveAcpSelection(target, options.bucket, sessionId, token, undefined, options.model);
  if (!selected.ok) {
    throw new Error(selected.detail);
  }
  return selected;
}

async function runInteractive(options: TerminalOptions, client: Connection): Promise<number> {
  const sessionId = randomUUID();
  const { baseUrl } = client.target;
  const { account, reason } = await chooseAccount(options, client, sessionId);
  const session = { sessionId, accountId: account.id, bucket: options.bucket, pid: process.pid };
  try {
    if (!account.mode) {
      throw new Error("Gateway daemon returned no account mode.");
    }
    if (options.account && !await postAcpEvent(baseUrl, { ...session, event: "session_start" }, client.token)) {
      throw new Error("Could not register the pinned session.");
    }
    const proxy = await loadRawProxyUrl(resolveDbPath(), account.id, account.proxyUrl, account.hasProxyAuth);
    if (!proxy.ok) {
      throw new Error(proxy.error);
    }
    const env = buildIsolatedEnv({ ...account, homePath: homeForLaunch(account), proxyUrl: proxy.proxyUrl });
    const status = `[agy-gateway] Account: ${account.alias} (mode=${account.mode}, policy=${reason})`;
    console.error(terminalText(redactAndTrim(status, 300)));
    return await runChild(options.extraArgs, env);
  } finally {
    const released = await postAcpEvent(baseUrl, { ...session, event: "session_release" }, client.token);
    if (!released) {
      console.error("[agy-gateway] Could not confirm session release.");
    }
  }
}

async function runChild(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const child = spawn(resolveAgyBinary(), args, { stdio: "inherit", env });
  const interrupt = () => child.kill("SIGINT");
  const terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    const [code, signal] = await once(child, "close") as [number | null, NodeJS.Signals | null];
    return code ?? (signal ? 128 + constants.signals[signal] : 1);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

export async function runTerminal(options: TerminalOptions): Promise<number> {
  if (options.command === "doctor") {
    return doctor(options.fix);
  }
  const client = connection(options);
  if (options.command === "list") {
    const payload = await fetchAccounts(client.target.baseUrl, client.token);
    console.log(formatAccounts(parseAccounts(payload)));
    return 0;
  }
  return runInteractive(options, client);
}
