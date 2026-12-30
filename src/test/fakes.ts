import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Captured from a real `agy usage --json` invocation on 2026-12-26. */
export const REAL_USAGE_PAYLOAD: unknown = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t6%\t2026-12-26T23:09:46Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator.",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.057479459792375565,
              reset_time: "2026-12-26T23:09:46Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "You have used some of your 5-hour limit.",
              window: "5h",
              remaining_fraction: 0.4115464985370636,
              reset_time: "2026-12-26T10:27:56Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              description: "You have hit your weekly limit.",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-12-30T22:46:22Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              description: "You have hit your weekly limit, the 5-hour limit does not currently apply.",
              window: "5h",
              disabled: true,
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
};

export interface FakeUsageNumbers {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly thinkingTokens?: number;
  readonly cacheReadTokens?: number;
  readonly totalTokens?: number;
}

export function fakeUsage(numbers: FakeUsageNumbers = {}): Record<string, number> {
  return {
    input_tokens: numbers.inputTokens ?? 120,
    output_tokens: numbers.outputTokens ?? 9,
    thinking_tokens: numbers.thinkingTokens ?? 4,
    cache_read_tokens: numbers.cacheReadTokens ?? 30,
    total_tokens: numbers.totalTokens ?? 163,
  };
}

export function successStreamEvents(
  deltas: readonly string[],
  options: { readonly response?: string; readonly usage?: FakeUsageNumbers } = {},
): Record<string, unknown>[] {
  const deltasAsEvents = deltas.map((delta, index) => ({
    event: "step_update",
    step_update: {
      step_type: "agent_response",
      state: index === deltas.length - 1 ? "DONE" : "ACTIVE",
      text_delta: delta,
    },
  }));
  return [
    { event: "init", conversation_id: "conv-fake", model: "gemini-4-neon" },
    ...deltasAsEvents,
    {
      event: "result",
      result: {
        status: "SUCCESS",
        response: options.response ?? deltas.join(""),
        usage: fakeUsage(options.usage),
      },
    },
  ];
}

export interface FakePrintBehavior {
  readonly events?: readonly unknown[];
  readonly rawLines?: readonly string[];
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly delayMs?: number;
  readonly hang?: boolean;
  readonly failOnConversation?: boolean;
  readonly conversationFailStderr?: string;
  readonly failOnServer?: boolean;
  readonly serverFailStderr?: string;
  readonly noiseIntervalMs?: number;
  readonly noiseLines?: readonly string[];
  readonly noiseStderr?: string;
}

export interface FakeServerBehavior {
  readonly active?: boolean;
  readonly startFails?: boolean;
  readonly statusDelayMs?: number;
  readonly startDelayMs?: number;
  readonly stopDelayMs?: number;
}

export interface FakeLoginBehavior {
  readonly url?: string;
  readonly preText?: string;
  readonly expectedCode?: string;
  readonly plans?: readonly string[];
  readonly planHeader?: string;
  readonly expectedPlanIndex?: number;
  readonly failExit?: number;
  readonly failMessage?: string;
}

export interface FakeHomeBehavior {
  readonly autoAuth?: boolean;
  readonly loggedIn?: boolean;
  readonly email?: string;
  readonly authLabel?: string;
  readonly usageExitCode?: number;
  readonly usageStderr?: string;
  readonly login?: FakeLoginBehavior;
  readonly print?: FakePrintBehavior;
  readonly server?: FakeServerBehavior;
}

export interface FakeAgyConfig {
  readonly logFile: string;
  readonly usagePayload: unknown;
  readonly default: FakeHomeBehavior;
  readonly homes?: Readonly<Record<string, FakeHomeBehavior>>;
}

export interface FakeAgyCall {
  readonly args: readonly string[];
  readonly home: string;
  readonly proxy: string | null;
  readonly pid: number;
}

export interface FakeAgyFixture {
  readonly scriptPath: string;
  readonly configPath: string;
  readonly logPath: string;
  readonly env: NodeJS.ProcessEnv;
  writeConfig(config: FakeAgyConfig): void;
  readCalls(): FakeAgyCall[];
}

const FAKE_AGY_SOURCE = [
  "#!/usr/bin/env node",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "function main() {",
  "  const config = JSON.parse(fs.readFileSync(process.env.FAKE_AGY_CONFIG, 'utf8'));",
  "  const args = process.argv.slice(2);",
  "  const home = process.env.HOME || '';",
  "  const key = path.basename(home);",
  "  const mode = Object.assign({}, config.default || {}, (config.homes || {})[key] || {});",
  "  if (config.logFile) {",
  "    fs.appendFileSync(config.logFile, JSON.stringify({ args: args, home: key, proxy: process.env.HTTPS_PROXY || null, pid: process.pid }) + '\\n');",
  "  }",
  "  const marker = path.join(home, '.fake-auth');",
  "  const loggedIn = mode.loggedIn !== undefined ? mode.loggedIn === true : (mode.autoAuth === true || fs.existsSync(marker));",
  "  if (args[0] === 'login' && args[1] === '--status') {",
  "    if (loggedIn) {",
  "      var who = mode.email ? (mode.email + (mode.authLabel ? ' (' + mode.authLabel + ')' : ' (Google OAuth)') + '.') : 'fake';",
  "      process.stdout.write('Signed in as ' + who + '\\n');",
  "      process.exit(0);",
  "    }",
  "    process.stderr.write('Not logged in\\n'); process.exit(1);",
  "  }",
  "  if (args[0] === 'usage' && args[1] === '--json') {",
  "    if (mode.usageExitCode) { process.stderr.write(mode.usageStderr || 'usage failed'); process.exit(mode.usageExitCode); }",
  "    process.stdout.write(JSON.stringify(config.usagePayload));",
  "    process.exit(0);",
  "  }",
  "  if (args[0] === 'login' && args[1] === '--no-browser') {",
  "    const login = mode.login || {};",
  "    const url = login.url || 'https://accounts.google.com/o/oauth2/v2/auth?client_id=fake-client&response_type=code&scope=openid&state=fake-state';",
  "    process.stdout.write((login.preText || 'Open this URL in your browser:\\n') + url + '\\n');",
  "    process.stdin.setEncoding('utf8');",
  "    var buffer = '';",
  "    var stage = 'code';",
  "    process.stdin.on('data', function (chunk) {",
  "      buffer += chunk;",
  "      while (true) {",
  "        var newline = buffer.indexOf('\\n');",
  "        if (newline < 0) { return; }",
  "        var line = buffer.slice(0, newline).trim();",
  "        buffer = buffer.slice(newline + 1);",
  "        if (stage === 'code') {",
  "          if (login.expectedCode && line !== login.expectedCode) { process.stderr.write('invalid authorization code\\n'); process.exit(1); }",
  "          if (Array.isArray(login.plans) && login.plans.length > 0) {",
  "            stage = 'plan';",
  "            process.stdout.write((login.planHeader || 'Select a plan:') + '\\n');",
  "            for (var i = 0; i < login.plans.length; i += 1) {",
  "              process.stdout.write('  ' + (i + 1) + '. ' + login.plans[i] + '\\n');",
  "            }",
  "            process.stdout.write('Enter plan number (1-' + login.plans.length + ', or q to cancel): ');",
  "            continue;",
  "          }",
  "          if (login.failExit) { process.stderr.write(login.failMessage || 'login failed\\n'); process.exit(login.failExit); }",
  "          fs.writeFileSync(marker, 'fake-auth\\n');",
  "          process.stdout.write('Login succeeded\\n');",
  "          process.exit(0);",
  "        }",
  "        if (stage === 'plan') {",
  "          if (line.toLowerCase() === 'q') { process.stderr.write('login cancelled\\n'); process.exit(1); }",
  "          var chosen = Number.parseInt(line, 10);",
  "          if (!Number.isInteger(chosen) || chosen < 1 || chosen > login.plans.length) {",
  "            process.stderr.write('Invalid selection ' + JSON.stringify(line) + '. Enter a number between 1 and ' + login.plans.length + ', or q to cancel.\\n');",
  "            process.exit(1);",
  "          }",
  "          if (login.expectedPlanIndex && chosen !== login.expectedPlanIndex) { process.stderr.write('unexpected plan index ' + chosen + '\\n'); process.exit(1); }",
  "          if (login.failExit) { process.stderr.write(login.failMessage || 'login failed\\n'); process.exit(login.failExit); }",
  "          fs.writeFileSync(marker, 'fake-auth-plan-' + chosen + '\\n');",
  "          process.stdout.write('Signed in (' + login.plans[chosen - 1] + ').\\n');",
  "          process.exit(0);",
  "        }",
  "      }",
  "    });",
  "    process.stdin.on('end', function () { process.exit(1); });",
  "    return;",
  "  }",
  "  if (args[0] === 'server' && mode.server) {",
  "    const server = mode.server;",
  "    const finishServer = function () {",
  "      if (args[1] === 'status') { process.stdout.write('Status: ' + (server.active ? 'running' : 'inactive') + '\\n'); process.exit(0); }",
  "      if (args[1] === 'start') { if (server.startFails) { process.stderr.write('server start failed\\n'); process.exit(1); } process.stdout.write('started\\n'); process.exit(0); }",
  "      if (args[1] === 'stop') { process.stdout.write('stopped\\n'); process.exit(0); }",
  "    };",
  "    const delay = args[1] === 'stop' ? (server.stopDelayMs || 0) : args[1] === 'start' ? (server.startDelayMs || 0) : (server.statusDelayMs || 0);",
  "    if (delay > 0) { setTimeout(finishServer, delay); return; }",
  "    finishServer();",
  "    return;",
  "  }",
  "  if (args[0] === '--no-server' && args[1] === 'acp') {",
  "    process.stdin.setEncoding('utf8');",
  "    process.stderr.write('ACP_HOME=' + key + ' PROXY=' + (process.env.HTTPS_PROXY || '') + ' ARGS=' + args.slice(2).join(',') + '\\n');",
  "    process.stdin.on('data', function (chunk) { process.stdout.write(chunk); });",
  "    process.stdin.on('end', function () { process.exit(0); });",
  "    return;",
  "  }",
  "  if (args.indexOf('--output-format') >= 0 && args.indexOf('stream-json') >= 0) {",
  "    const print = mode.print || { events: [], exitCode: 0 };",
  "    if (print.failOnConversation && args.indexOf('--conversation') >= 0) { process.stderr.write(print.conversationFailStderr || 'conversation not found\\n'); process.exit(1); }",
  "    if (print.failOnServer && args.indexOf('--server') >= 0) { process.stderr.write(print.serverFailStderr || 'shared server unavailable\\n'); process.exit(1); }",
  "    if (print.noiseIntervalMs && (print.noiseLines || print.noiseStderr)) {",
  "      setInterval(function () {",
  "        for (const line of print.noiseLines || []) { process.stdout.write(line + '\\n'); }",
  "        if (print.noiseStderr) { process.stderr.write(print.noiseStderr); }",
  "      }, print.noiseIntervalMs);",
  "    }",
  "    if (print.hang) { setInterval(function () {}, 1000); return; }",
  "    const events = print.events || [];",
  "    var index = 0;",
  "    const finish = function () {",
  "      const rawLines = print.rawLines || [];",
  "      for (const raw of rawLines) { process.stdout.write(raw + '\\n'); }",
  "      if (print.stderr) { process.stderr.write(print.stderr); }",
  "      process.exit(print.exitCode || 0);",
  "    };",
  "    const emitNext = function () {",
  "      if (index >= events.length) { finish(); return; }",
  "      process.stdout.write(JSON.stringify(events[index]) + '\\n');",
  "      index += 1;",
  "      if (print.delayMs) { setTimeout(emitNext, print.delayMs); } else { emitNext(); }",
  "    };",
  "    emitNext();",
  "    return;",
  "  }",
  "  process.stderr.write('fake agy: unsupported args ' + args.join(' ') + '\\n');",
  "  process.exit(2);",
  "}",
  "main();",
  "",
].join("\n");

export function installFakeAgy(rootDirectory: string): FakeAgyFixture {
  const binDirectory = join(rootDirectory, "fake-bin");
  mkdirSync(binDirectory, { recursive: true, mode: 0o700 });
  const scriptPath = join(binDirectory, "agy");
  const configPath = join(rootDirectory, "fake-agy-config.json");
  const logPath = join(rootDirectory, "fake-agy-calls.ndjson");
  writeFileSync(scriptPath, FAKE_AGY_SOURCE, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  const fixture: FakeAgyFixture = {
    scriptPath,
    configPath,
    logPath,
    env: { ...process.env, FAKE_AGY_CONFIG: configPath },
    writeConfig(config: FakeAgyConfig): void {
      writeFileSync(configPath, JSON.stringify(config), "utf8");
    },
    readCalls(): FakeAgyCall[] {
      if (!existsSync(logPath)) {
        return [];
      }
      const raw = readFileSync(logPath, "utf8");
      return raw
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as FakeAgyCall);
    },
  };
  fixture.writeConfig({
    logFile: logPath,
    usagePayload: REAL_USAGE_PAYLOAD,
    default: { autoAuth: true },
  });
  return fixture;
}
