import { parseSelectedAccount, type SelectedAccount } from "../acp/selection.js";
import type { AccountMode, RoutingBucket } from "../core/types.js";

type Command = "serve" | "run" | "list" | "doctor";
const commands = new Map<string, Command>([
  ["serve", "serve"], ["start", "serve"], ["run", "run"], ["exec", "run"],
  ["list", "list"], ["ls", "list"], ["accounts", "list"], ["doctor", "doctor"],
]);

export interface TerminalOptions {
  readonly command: Command;
  readonly help: boolean;
  readonly version: boolean;
  readonly fix: boolean;
  readonly account: string | undefined;
  readonly model: string | undefined;
  readonly bucket: RoutingBucket;
  readonly gatewayUrl: string | undefined;
  readonly token: string | undefined;
  readonly extraArgs: readonly string[];
}

export const USAGE = [
  "Usage: agy-gateway [serve|start]",
  "       agy-gateway run [--bucket auto|gemini|3p] [--account alias-or-id] [--model hint] [-- agy args...]",
  "       agy-gateway list",
  "       agy-gateway doctor [--fix]",
  "Aliases: exec for run, ls and accounts for list",
  "run and list accept --gateway-url URL and --auth-token TOKEN.",
  "Use --help (-h) or --version (-v) with any command.",
].join("\n");

export function parseTerminalArgs(argv: readonly string[]): TerminalOptions {
  const first = argv[0];
  const explicit = first !== undefined && !first.startsWith("-");
  const command = explicit ? commands.get(first) : "serve";
  if (!command) {
    throw new Error("Unknown command. See agy-gateway --help.");
  }
  const separator = argv.indexOf("--");
  if (separator >= 0 && command !== "run") {
    throw new Error("Only run accepts child arguments.");
  }
  const args = argv.slice(explicit ? 1 : 0, separator < 0 ? argv.length : separator);
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (["--help", "-h", "--version", "-v"].includes(key) || (command === "doctor" && key === "--fix")) {
      flags.add(key);
      continue;
    }
    const connection = (command === "run" || command === "list") && ["--gateway-url", "--auth-token"].includes(key);
    const routing = command === "run" && ["--account", "--model", "--bucket"].includes(key);
    if (!connection && !routing) {
      throw new Error("Unknown option. Pass agy arguments after run --.");
    }
    const value = args[++index]?.trim();
    if (!value || value.startsWith("-") || values.has(key)) {
      throw new Error(`Expected one value for ${key}.`);
    }
    values.set(key, value);
  }
  const bucket = values.get("--bucket") ?? "auto";
  if (bucket !== "auto" && bucket !== "gemini" && bucket !== "3p") {
    throw new Error("--bucket must be auto, gemini, or 3p.");
  }
  return {
    command, bucket, help: flags.has("-h") || flags.has("--help"), version: flags.has("-v") || flags.has("--version"),
    fix: flags.has("--fix"), account: values.get("--account"), model: values.get("--model"),
    gatewayUrl: values.get("--gateway-url"), token: values.get("--auth-token"),
    extraArgs: separator < 0 ? [] : argv.slice(separator + 1),
  };
}

interface ListedAccount extends SelectedAccount {
  readonly mode: AccountMode;
  readonly status: string;
  readonly gemini: string;
  readonly thirdParty: string;
}

function record(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

function percentage(window: unknown): string {
  const { disabled, remainingPct } = record(window);
  if (disabled === true) {
    return "off";
  }
  return typeof remainingPct === "number" && Number.isFinite(remainingPct) ? `${remainingPct}%` : "-";
}

export function parseAccounts(raw: unknown): ListedAccount[] {
  const payload = record(raw);
  if (payload.ok !== true || !Array.isArray(payload.accounts)) {
    throw new Error("Invalid gateway daemon accounts response.");
  }
  return payload.accounts.map((item: unknown) => {
    const account = parseSelectedAccount(item);
    const { status, quota } = record(item);
    if (!account?.mode || typeof status !== "string") {
      throw new Error("Invalid gateway account metadata.");
    }
    const { gemini5h, geminiWeekly, thirdParty5h, thirdPartyWeekly } = record(quota);
    return {
      ...account, mode: account.mode, status,
      gemini: percentage(gemini5h) + "/" + percentage(geminiWeekly),
      thirdParty: percentage(thirdParty5h) + "/" + percentage(thirdPartyWeekly),
    };
  });
}

export function selectPin(accounts: readonly ListedAccount[], pin: string): ListedAccount {
  const exact = accounts.find(account => account.id === pin);
  const matches = exact ? [exact] : accounts.filter(account => account.alias.toLowerCase() === pin.toLowerCase());
  if (matches.length !== 1) {
    throw new Error(matches.length ? "Ambiguous alias. Use an exact account ID." : "Account not found.");
  }
  const account = matches[0];
  if (account.status !== "ok") {
    throw new Error(`Account unavailable (${terminalText(account.status)}).`);
  }
  return account;
}

export function terminalText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

function cellWidth(value: string): number {
  // Common wide terminal characters, including Korean aliases.
  const wide = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Emoji_Presentation}]/gu;
  return [...value.replace(/\p{Mark}/gu, "").replace(wide, "  ")].length;
}

export function formatAccounts(accounts: readonly ListedAccount[]): string {
  const header = ["ALIAS", "MODE", "STATUS", "GEMINI 5H/W", "3P 5H/W"];
  const rows = [header, ...accounts.map(account => [
    terminalText(account.alias), account.mode, terminalText(account.status), account.gemini, account.thirdParty,
  ])];
  const widths = header.map((_, column) => rows.reduce((width, row) => Math.max(width, cellWidth(row[column])), 0));
  return rows.map(row => {
    const padded = row.map((cell, index) => cell + " ".repeat(widths[index] - cellWidth(cell)));
    return padded.join("  ").trimEnd();
  }).join("\n");
}
