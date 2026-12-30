import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { redactAndTrim, redactedErrorMessage } from "../core/redact.js";
import type { ValidationResult } from "../core/settings.js";
import { classifyAgyError } from "../core/quota.js";
import type { Account, LoginStatusResult, UsageFetchResult } from "../core/types.js";
import type { GatewayStore } from "../store/db.js";
import { buildIsolatedEnv, resolveAgyBinary, type AccountProcessTarget } from "./agy-env.js";
import {
  allocateLoginHomePath,
  defaultAccountsRoot,
  prepareIsolatedHome,
  removeIsolatedHome,
  type IsolatedHomeOptions,
} from "./isolated-home.js";
import {
  KILL_ESCALATION_MS,
  LOGIN_TOTAL_TIMEOUT_MS,
  LOGIN_URL_WAIT_MS,
  terminateChild,
} from "./process-utils.js";

const LOGIN_CAPTURE_CHARACTERS = 262_144;
const MAX_AUTHORIZATION_CODE_CHARACTERS = 4096;
const MAX_PLAN_OPTIONS = 50;
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const URL_PATTERN = /https:\/\/[^\s"'<>]+/g;
const PLAN_PROMPT_PATTERN = /Enter plan number \(1[-–](\d+),\s*or q to cancel\):/i;
const PLAN_HEADER_PATTERN = /^Select a plan(?:\s+for\s+[^\r\n]+)?:$/i;
const PLAN_OPTION_PATTERN = /^\s*(?:>\s*)?(\d+)[.)]\s+(.+?)\s*$/;
const MINUTE_MS = 60_000;

export interface LoginRunnerLike {
  readonly binary: string;
  checkLoginStatus(account: AccountProcessTarget): Promise<LoginStatusResult>;
  fetchUsage(account: AccountProcessTarget, nowMs?: number): Promise<UsageFetchResult>;
}

export interface LoginFlowDependencies {
  readonly store: GatewayStore;
  readonly runner: LoginRunnerLike;
  readonly binary?: string;
  readonly hostHome?: string;
  readonly accountsRoot?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly urlWaitMs?: number;
  readonly totalTimeoutMs?: number;
  readonly onClose?: (sessionId: string) => void;
}

export type LoginFailureCode =
  | "invalid_code"
  | "invalid_plan"
  | "login_failed"
  | "not_signed_in"
  | "alias_taken"
  | "duplicate_account"
  | "cancelled"
  | "expired"
  | "storage_error";

export interface LoginPlanOption {
  readonly index: number;
  readonly label: string;
}

export interface LoginPlanPrompt {
  readonly header: string;
  readonly options: readonly LoginPlanOption[];
}

export type LoginSubmitResult =
  | { readonly ok: true; readonly account: Account; readonly usageWarning: string | null }
  | {
      readonly ok: true;
      readonly status: "plan_selection_required";
      readonly sessionId: string;
      readonly alias: string;
      readonly planPrompt: LoginPlanPrompt;
      readonly expiresAt: string;
    }
  | { readonly ok: false; readonly code: LoginFailureCode; readonly error: string };

export interface InteractiveLoginHandle {
  readonly sessionId: string;
  readonly alias: string;
  readonly homePath: string;
  readonly loginUrl: string;
  readonly expiresAt: string;
  submitCode(code: string): Promise<LoginSubmitResult>;
  selectPlan(planIndex: unknown): Promise<LoginSubmitResult>;
  cancel(): Promise<void>;
}

export type LoginStartResult =
  | { readonly ok: true; readonly handle: InteractiveLoginHandle }
  | { readonly ok: false; readonly error: string };

interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error: string | null;
}

type UrlWaitOutcome =
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "exit" }
  | { readonly kind: "timeout" };

type LoginPhase =
  | "starting"
  | "waiting_for_code"
  | "submitting"
  | "selecting_plan"
  | "submitting_plan"
  | "completed"
  | "cancelled"
  | "expired"
  | "failed";

interface LoginSessionParameters {
  readonly alias: string;
  readonly proxyUrl: string | null;
  readonly homePath: string;
  readonly accountsRoot: string;
  readonly hostHome: string;
  readonly binary: string;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly urlWaitMs: number;
  readonly totalTimeoutMs: number;
  readonly deps: LoginFlowDependencies;
}

export function extractOAuthUrl(raw: string): string | null {
  const clean = raw.replace(ANSI_ESCAPE_PATTERN, "");
  const candidates = (clean.match(URL_PATTERN) ?? [])
    .map((candidate) => candidate.replace(/[),.;]+$/g, ""))
    .filter(isValidUrl);
  const preferred = candidates.find((candidate) =>
    /accounts\.google\.com|oauth2|client_id=|signin|\/auth/i.test(candidate),
  );
  return preferred ?? candidates[0] ?? null;
}

function isValidUrl(candidate: string): boolean {
  try {
    return new URL(candidate).protocol === "https:";
  } catch {
    return false;
  }
}

export function validateAuthorizationCode(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, error: "code must be a string." };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Authorization code is required." };
  }
  if ([...trimmed].length > MAX_AUTHORIZATION_CODE_CHARACTERS) {
    return { ok: false, error: "Authorization code is too long." };
  }
  if (/\s|[\p{Cc}\p{Cf}]/u.test(trimmed)) {
    return { ok: false, error: "Authorization code must not contain whitespace or control characters." };
  }
  return { ok: true, value: trimmed };
}

export function extractPlanSelectionPrompt(raw: string): LoginPlanPrompt | null {
  const clean = raw.replace(ANSI_ESCAPE_PATTERN, "");
  const promptMatch = PLAN_PROMPT_PATTERN.exec(clean);
  if (promptMatch === null) {
    return null;
  }
  const maxOption = Number.parseInt(promptMatch[1] ?? "", 10);
  if (!Number.isInteger(maxOption) || maxOption < 1 || maxOption > MAX_PLAN_OPTIONS) {
    return null;
  }
  const beforePrompt = clean.slice(0, promptMatch.index);
  const lines = beforePrompt.split(/\r?\n/u);
  let startIndex = 0;
  let header = "Select a plan:";
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index]?.trim() ?? "";
    if (PLAN_HEADER_PATTERN.test(trimmed)) {
      header = redactAndTrim(trimmed, 200);
      startIndex = index + 1;
      break;
    }
  }
  const seen = new Map<number, LoginPlanOption>();
  for (const line of lines.slice(startIndex)) {
    const match = PLAN_OPTION_PATTERN.exec(line);
    if (match === null) {
      continue;
    }
    const index = Number.parseInt(match[1] ?? "", 10);
    const label = redactAndTrim(match[2] ?? "", 200);
    if (index >= 1 && index <= maxOption && label.length > 0 && !seen.has(index)) {
      seen.set(index, { index, label });
    }
  }
  const options = [...seen.values()].sort((left, right) => left.index - right.index);
  if (options.length === 0) {
    return null;
  }
  return { header, options };
}

export function validatePlanSelection(raw: unknown, maxIndex: number): ValidationResult<number> {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\s*\d+\s*$/.test(raw)
        ? Number.parseInt(raw.trim(), 10)
        : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxIndex) {
    return { ok: false, error: `Plan selection must be an integer between 1 and ${maxIndex}.` };
  }
  return { ok: true, value: parsed };
}

function appendBounded(current: string, chunk: string, limitChars: number): string {
  return current.length >= limitChars ? current : current + chunk;
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

function stripTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

class InteractiveLoginSession {
  private readonly params: LoginSessionParameters;
  private readonly sessionId: string;
  private readonly expiresAt: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly urlWaiter = Promise.withResolvers<UrlWaitOutcome>();
  private readonly planPromptWaiter = Promise.withResolvers<LoginPlanPrompt>();
  private readonly exitDeferred = Promise.withResolvers<ChildExit>();
  private readonly completion = Promise.withResolvers<LoginSubmitResult>();
  private rawOutput = "";
  private postCodeOffset = 0;
  private stdinError: string | null = null;
  private loginUrl: string | null = null;
  private planPrompt: LoginPlanPrompt | null = null;
  private selectedPlanLabel: string | null = null;
  private exitInfo: ChildExit | null = null;
  private phase: LoginPhase = "starting";
  private outcomeSettled = false;
  private commitClaimed = false;
  private onCloseNotified = false;
  private urlWaiterSettled = false;
  private planPromptSettled = false;
  private cleanupPromise: Promise<unknown> | null = null;
  private expiryTimer: NodeJS.Timeout | null = null;
  private killEscalation: NodeJS.Timeout | null = null;
  private submitPromise: Promise<LoginSubmitResult> | null = null;
  private planSubmitPromise: Promise<LoginSubmitResult> | null = null;

  constructor(params: LoginSessionParameters) {
    this.params = params;
    this.sessionId = randomUUID();
    this.expiresAt = new Date(Date.now() + params.totalTimeoutMs).toISOString();
    const env = buildIsolatedEnv({ homePath: params.homePath, proxyUrl: params.proxyUrl, mode: "isolated" }, params.baseEnv);
    this.child = spawn(params.binary, ["login", "--no-browser"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.attachChildListeners();
  }

  async begin(): Promise<LoginStartResult> {
    const urlTimer = setTimeout(() => this.settleUrlWaiter({ kind: "timeout" }), this.params.urlWaitMs);
    const outcome = await this.urlWaiter.promise;
    clearTimeout(urlTimer);
    if (outcome.kind !== "url") {
      this.killChild();
      if (outcome.kind === "timeout") {
        await this.exitDeferred.promise;
      }
      this.clearTimers();
      await this.ensureHomeRemoved();
      const message =
        outcome.kind === "timeout"
          ? `agy login did not print a sign-in URL within ${Math.round(this.params.urlWaitMs / 1000)} seconds.`
          : `agy login failed before printing a sign-in URL: ${this.exitSummary(this.exitInfo ?? { code: null, signal: null, error: null })}`;
      return { ok: false, error: redactAndTrim(message, 400) };
    }
    if (this.exitInfo !== null) {
      this.clearTimers();
      await this.ensureHomeRemoved();
      return { ok: false, error: redactAndTrim(`agy login exited immediately: ${this.exitSummary(this.exitInfo)}`, 400) };
    }
    this.loginUrl = outcome.url;
    this.phase = "waiting_for_code";
    this.expiryTimer = setTimeout(() => {
      void this.abortSession("expired", `Login session expired after ${Math.round(this.params.totalTimeoutMs / MINUTE_MS)} minutes.`);
    }, this.params.totalTimeoutMs);
    return { ok: true, handle: this.toHandle(outcome.url) };
  }

  private toHandle(loginUrl: string): InteractiveLoginHandle {
    return {
      sessionId: this.sessionId,
      alias: this.params.alias,
      homePath: this.params.homePath,
      loginUrl,
      expiresAt: this.expiresAt,
      submitCode: (rawCode: string): Promise<LoginSubmitResult> => this.submitCode(rawCode),
      selectPlan: (rawPlanIndex: unknown): Promise<LoginSubmitResult> => this.selectPlan(rawPlanIndex),
      cancel: (): Promise<void> => this.cancel(),
    };
  }

  private attachChildListeners(): void {
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.appendOutput(chunk));
    this.child.stderr.on("data", (chunk: string) => this.appendOutput(chunk));
    this.child.stdin.on("error", (error: Error) => {
      this.stdinError = redactedErrorMessage(error, 200);
    });
    this.child.on("error", (error: Error) => {
      this.recordExit({ code: null, signal: null, error: redactedErrorMessage(error, 300) });
    });
    this.child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      this.recordExit({ code, signal, error: null });
    });
  }

  private appendOutput(chunk: string): void {
    this.rawOutput = appendBounded(this.rawOutput, chunk, LOGIN_CAPTURE_CHARACTERS);
    if (this.loginUrl === null) {
      const found = extractOAuthUrl(this.rawOutput);
      if (found !== null) {
        this.loginUrl = found;
        this.settleUrlWaiter({ kind: "url", url: found });
      }
      return;
    }
    if (this.phase === "submitting" && !this.planPromptSettled) {
      const prompt = extractPlanSelectionPrompt(this.rawOutput.slice(this.postCodeOffset));
      if (prompt !== null) {
        this.planPrompt = prompt;
        this.planPromptSettled = true;
        this.planPromptWaiter.resolve(prompt);
      }
    }
  }

  private recordExit(info: ChildExit): void {
    if (this.exitInfo !== null) {
      return;
    }
    this.exitInfo = info;
    this.exitDeferred.resolve(info);
    if (this.loginUrl === null) {
      this.settleUrlWaiter({ kind: "exit" });
      return;
    }
    if (this.phase === "waiting_for_code") {
      this.failRunning(`agy login exited before an authorization code was submitted: ${this.exitSummary(info)}`);
    } else if (this.phase === "selecting_plan") {
      this.failRunning(`agy login exited before a plan was selected: ${this.exitSummary(info)}`);
    }
  }

  private exitSummary(info: ChildExit): string {
    const combined = `${this.rawOutput}\n${this.stdinError ?? ""}`.trim();
    if (combined.length > 0) {
      return classifyAgyError(combined, info.code).summary;
    }
    return info.error ?? `agy login exited with code ${info.code ?? "unknown"}.`;
  }

  private settleUrlWaiter(outcome: UrlWaitOutcome): void {
    if (this.urlWaiterSettled) {
      return;
    }
    this.urlWaiterSettled = true;
    this.urlWaiter.resolve(outcome);
  }

  private settleOutcome(result: LoginSubmitResult): void {
    if (this.outcomeSettled) {
      return;
    }
    this.outcomeSettled = true;
    this.clearTimers();
    this.completion.resolve(result);
    if (!this.onCloseNotified) {
      this.onCloseNotified = true;
      this.params.deps.onClose?.(this.sessionId);
    }
  }

  private clearKillEscalation(): void {
    if (this.killEscalation !== null) {
      clearTimeout(this.killEscalation);
      this.killEscalation = null;
    }
  }

  private clearTimers(): void {
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    this.clearKillEscalation();
  }

  private ensureHomeRemoved(): Promise<unknown> {
    if (this.cleanupPromise === null) {
      const options: IsolatedHomeOptions = { accountsRoot: this.params.accountsRoot, hostHome: this.params.hostHome };
      this.cleanupPromise = removeIsolatedHome(this.params.homePath, options);
    }
    return this.cleanupPromise;
  }

  private killChild(): void {
    if (this.exitInfo !== null) {
      return;
    }
    terminateChild(this.child, "SIGTERM");
    if (this.killEscalation === null) {
      this.killEscalation = setTimeout(() => terminateChild(this.child, "SIGKILL"), KILL_ESCALATION_MS);
    }
  }

  private failRunning(message: string): void {
    this.phase = "failed";
    this.clearKillEscalation();
    void this.ensureHomeRemoved().then(() => {
      this.settleOutcome({ ok: false, code: "login_failed", error: redactAndTrim(message, 400) });
    });
  }

  private async abortSession(code: "cancelled" | "expired", message: string): Promise<void> {
    if (this.phase === "completed" || this.commitClaimed) {
      return;
    }
    if (this.phase === "cancelled" || this.phase === "expired" || this.phase === "failed") {
      await this.completion.promise.then(() => undefined);
      return;
    }
    this.phase = code;
    this.killChild();
    await this.exitDeferred.promise;
    this.clearKillEscalation();
    await this.ensureHomeRemoved();
    this.settleOutcome({ ok: false, code, error: redactAndTrim(message, 400) });
  }

  private async failSubmission(code: LoginFailureCode, message: string): Promise<LoginSubmitResult> {
    this.phase = "failed";
    this.clearKillEscalation();
    await this.ensureHomeRemoved();
    this.settleOutcome({ ok: false, code, error: redactAndTrim(message, 400) });
    return this.completion.promise;
  }

  private async findDuplicateForLogin(email: string | null, planLabel: string | null): Promise<Account | null> {
    if (email === null || email.trim().length === 0) {
      return null;
    }
    const { store, runner } = this.params.deps;
    const direct = store.findDuplicateAccount(email, planLabel);
    if (direct !== null) {
      return direct;
    }
    // Backfill legacy rows created before email tracking so duplicates are caught even before the first poll.
    const normalizedPlan = (planLabel ?? "").trim().toLowerCase();
    const candidates = store
      .listAccounts()
      .filter((existing) => existing.email === null && (existing.planLabel ?? "").trim().toLowerCase() === normalizedPlan);
    for (const existing of candidates) {
      if (this.outcomeSettled) {
        return null;
      }
      try {
        const probe = await runner.checkLoginStatus(existing);
        if (probe.loggedIn && probe.email) {
          store.updateAccount(existing.id, { email: probe.email, touchUpdatedAt: false });
          if (probe.email.trim().toLowerCase() === email.trim().toLowerCase()) {
            return existing;
          }
        }
      } catch {
        // Ignore transient probe failures on unrelated accounts.
      }
    }
    return store.findDuplicateAccount(email, planLabel);
  }

  private async persistAccount(
    usage: UsageFetchResult,
    email: string | null,
    planLabel: string | null,
  ): Promise<LoginSubmitResult> {
    if (this.outcomeSettled || this.commitClaimed || (this.phase !== "submitting" && this.phase !== "submitting_plan")) {
      return this.completion.promise;
    }
    const { alias, proxyUrl, homePath, deps } = this.params;
    if (deps.store.findAccountByAlias(alias) !== null) {
      return this.failSubmission("alias_taken", `Account alias "${alias}" already exists.`);
    }
    const duplicate = await this.findDuplicateForLogin(email, planLabel);
    if (this.outcomeSettled || this.commitClaimed || (this.phase !== "submitting" && this.phase !== "submitting_plan")) {
      return this.completion.promise;
    }
    if (duplicate !== null) {
      const planSuffix = planLabel ? ` (${planLabel})` : "";
      return this.failSubmission(
        "duplicate_account",
        `This Google account${planSuffix} is already added as "${duplicate.alias}".`,
      );
    }
    this.commitClaimed = true;
    const nowIso = new Date().toISOString();
    try {
      const created = deps.store.addAccount({
        id: randomUUID(),
        alias,
        email,
        planLabel,
        mode: "isolated",
        homePath,
        proxyUrl,
        status: "ok",
        statusReason: null,
        quota: usage.ok ? usage.snapshot : null,
        createdAt: nowIso,
      });
      const account = usage.ok
        ? (deps.store.updateAccount(created.id, { lastRefreshAt: nowIso, lastError: null }, nowIso) ?? created)
        : created;
      const usageWarning = usage.ok ? null : redactAndTrim(usage.error, 300);
      this.phase = "completed";
      this.settleOutcome({ ok: true, account, usageWarning });
      return this.completion.promise;
    } catch (error) {
      const code: LoginFailureCode = isUniqueConstraintError(error) ? "alias_taken" : "storage_error";
      return this.failSubmission(code, `Could not save account: ${redactedErrorMessage(error, 200)}`);
    }
  }

  private async finishAfterChildExit(exit: ChildExit, activePhase: "submitting" | "submitting_plan"): Promise<LoginSubmitResult> {
    if (this.outcomeSettled || this.phase !== activePhase) {
      return this.completion.promise;
    }
    if (exit.error !== null || exit.code !== 0) {
      return this.failSubmission("login_failed", this.exitSummary(exit));
    }
    const target: AccountProcessTarget = {
      homePath: this.params.homePath,
      proxyUrl: this.params.proxyUrl,
      mode: "isolated",
    };
    const status = await this.params.deps.runner.checkLoginStatus(target);
    if (this.outcomeSettled || this.phase !== activePhase) {
      return this.completion.promise;
    }
    if (!status.loggedIn) {
      return this.failSubmission("not_signed_in", `Login did not produce a signed-in session: ${status.summary}`);
    }
    const usage = await this.params.deps.runner.fetchUsage(target, Date.now());
    if (this.outcomeSettled || this.phase !== activePhase) {
      return this.completion.promise;
    }
    return this.persistAccount(usage, status.email ?? null, this.selectedPlanLabel);
  }

  private async performSubmit(code: string): Promise<LoginSubmitResult> {
    if (this.phase !== "waiting_for_code" || this.outcomeSettled) {
      return this.completion.promise;
    }
    this.phase = "submitting";
    this.postCodeOffset = this.rawOutput.length;
    this.child.stdin.write(`${code}\n`);
    const next = await Promise.race([
      this.exitDeferred.promise.then((exit) => ({ kind: "exit" as const, exit })),
      this.planPromptWaiter.promise.then((prompt) => ({ kind: "plan_prompt" as const, prompt })),
    ]);
    if (this.outcomeSettled || this.phase !== "submitting") {
      return this.completion.promise;
    }
    if (next.kind === "plan_prompt") {
      if (this.exitInfo !== null) {
        return this.finishAfterChildExit(this.exitInfo, "submitting");
      }
      this.phase = "selecting_plan";
      return {
        ok: true,
        status: "plan_selection_required",
        sessionId: this.sessionId,
        alias: this.params.alias,
        planPrompt: next.prompt,
        expiresAt: this.expiresAt,
      };
    }
    return this.finishAfterChildExit(next.exit, "submitting");
  }

  private async performSelectPlan(planIndex: number): Promise<LoginSubmitResult> {
    if (this.phase !== "selecting_plan" || this.outcomeSettled) {
      return this.completion.promise;
    }
    this.phase = "submitting_plan";
    this.child.stdin.end(`${planIndex}\n`);
    const exit = await this.exitDeferred.promise;
    return this.finishAfterChildExit(exit, "submitting_plan");
  }

  private submitCode(rawCode: string): Promise<LoginSubmitResult> {
    if (this.outcomeSettled) {
      return this.completion.promise;
    }
    if (this.submitPromise !== null) {
      return this.submitPromise;
    }
    const validation = validateAuthorizationCode(rawCode);
    if (!validation.ok) {
      return Promise.resolve({ ok: false, code: "invalid_code", error: validation.error });
    }
    this.submitPromise = this.performSubmit(validation.value);
    return this.submitPromise;
  }

  private selectPlan(rawPlanIndex: unknown): Promise<LoginSubmitResult> {
    if (this.outcomeSettled) {
      return this.completion.promise;
    }
    if (this.planSubmitPromise !== null) {
      return this.planSubmitPromise;
    }
    if (this.phase !== "selecting_plan" || this.planPrompt === null) {
      return Promise.resolve({
        ok: false,
        code: "invalid_plan",
        error: "This login session is not waiting for a plan selection.",
      });
    }
    const maxIndex = this.planPrompt.options.reduce((max, option) => Math.max(max, option.index), 0);
    const validation = validatePlanSelection(rawPlanIndex, maxIndex);
    const chosen = validation.ok
      ? this.planPrompt.options.find((option) => option.index === validation.value) ?? null
      : null;
    if (!validation.ok || chosen === null) {
      return Promise.resolve({
        ok: false,
        code: "invalid_plan",
        error: validation.ok ? `Plan option ${validation.value} is not available.` : validation.error,
      });
    }
    this.selectedPlanLabel = chosen.label;
    this.planSubmitPromise = this.performSelectPlan(validation.value);
    return this.planSubmitPromise;
  }

  private async cancel(): Promise<void> {
    await this.abortSession("cancelled", "Login session cancelled.");
  }
}

/**
 * Spawn `agy login --no-browser` in a fresh isolated HOME, capture the sign-in URL,
 * and keep the child alive until submitCode(), cancel(), or the 5-minute timeout.
 */
export async function startInteractiveNoBrowserLogin(
  alias: string,
  proxyUrl: string | null,
  deps: LoginFlowDependencies,
): Promise<LoginStartResult> {
  const hostHome = deps.hostHome ?? homedir();
  const accountsRoot = deps.accountsRoot ?? defaultAccountsRoot(hostHome);
  const binary = deps.binary ?? deps.runner.binary ?? resolveAgyBinary(deps.baseEnv ?? process.env, hostHome);
  const targetHome = allocateLoginHomePath(accountsRoot, alias);
  const prepared = prepareIsolatedHome(targetHome, { accountsRoot, hostHome });
  if (!prepared.ok) {
    return { ok: false, error: redactAndTrim(`Could not prepare isolated home: ${prepared.error}`, 300) };
  }
  const session = new InteractiveLoginSession({
    alias,
    proxyUrl,
    homePath: stripTrailingSlash(prepared.homePath),
    accountsRoot,
    hostHome,
    binary,
    baseEnv: deps.baseEnv ?? process.env,
    urlWaitMs: deps.urlWaitMs ?? LOGIN_URL_WAIT_MS,
    totalTimeoutMs: deps.totalTimeoutMs ?? LOGIN_TOTAL_TIMEOUT_MS,
    deps,
  });
  return session.begin();
}
