import { classifyAgyError, failoverEligibleForKind } from "../core/quota.js";
import { redactSecrets } from "../core/redact.js";
import type { AgyErrorClassification } from "../core/types.js";

export type Frame = Readonly<Record<string, unknown>>;
export interface SessionState {
  readonly virtualSessionId?: string;
  readonly activeChildSessionId?: string;
  readonly initializeParams?: Frame;
  readonly sessionNewParams?: Frame;
  readonly currentModel?: string;
  readonly currentThoughtLevel?: string;
  readonly currentMode?: string;
}

export function record(value: unknown): Frame {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Frame : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function rewrite(frame: Frame, from?: string, to?: string): Frame {
  if (!from || !to || from === to) {
    return frame;
  }
  return ["params", "result"].reduce((current, key) => {
    const fields = record(current[key]);
    return fields.sessionId === from ? { ...current, [key]: { ...fields, sessionId: to } } : current;
  }, frame);
}

export function rewriteClientMessageSessionId(frame: Frame, state: SessionState): Frame {
  return rewrite(frame, state.virtualSessionId, state.activeChildSessionId);
}

export function rewriteAgentMessageSessionId(frame: Frame, state: SessionState): Frame {
  return rewrite(frame, state.activeChildSessionId, state.virtualSessionId);
}

function option(state: SessionState, id: unknown, value: unknown): SessionState {
  if (typeof value !== "string" || !value) {
    return state;
  }
  switch (id) {
    case "model": { return { ...state, currentModel: value }; }
    case "thought_level": { return { ...state, currentThoughtLevel: value }; }
    case "mode": { return { ...state, currentMode: value }; }
    default: { return state; }
  }
}

function applyOptions(state: SessionState, source: Frame): SessionState {
  const options: unknown[] = Array.isArray(source.configOptions) ? source.configOptions : [];
  return options.reduce<SessionState>((current, entry) => {
    const item = record(entry);
    return option(current, item.id ?? item.category, item.currentValue);
  }, state);
}

/** Apply acknowledged client requests or agent updates. Bootstrap never replaces client preferences. */
export function trackSession(state: SessionState, request: Frame, result: Frame = {}): SessionState {
  const params = record(request.params);
  switch (request.method) {
    case "initialize": { return { ...state, initializeParams: params }; }
    case "session/load":
    case "session/new": {
      const loaded = request.method === "session/load" ? stringValue(params.sessionId) : undefined;
      const virtualSessionId = loaded ?? stringValue(result.sessionId);
      const previous = loaded && loaded === state.virtualSessionId ? state : {};
      const { cwd, mcpServers, _meta } = params;
      return applyOptions({
        ...previous, initializeParams: state.initializeParams,
        sessionNewParams: { cwd, mcpServers, ...(_meta === undefined ? {} : { _meta }) },
        virtualSessionId,
        activeChildSessionId: stringValue(result.sessionId) ?? previous.activeChildSessionId ?? loaded,
        currentModel: stringValue(record(result.models).currentModelId) ?? previous.currentModel,
        currentMode: stringValue(record(result.modes).currentModeId) ?? previous.currentMode,
      }, result);
    }
    case "session/set_config_option": {
      return applyOptions(option(state, params.configId, params.value), result);
    }
    case "session/set_model": { return option(state, "model", params.modelId); }
    case "session/set_mode": { return option(state, "mode", params.modeId); }
    case "session/update": {
      const update = record(params.update);
      if (update.sessionUpdate === "config_option_update") {
        return applyOptions(state, update);
      }
      return update.sessionUpdate === "current_mode_update" ? option(state, "mode", update.currentModeId) : state;
    }
    default: { return state; }
  }
}

export const MAX_HANDOFF_CHARS = 12_000;
const USER_LIMIT = 2_000;
const ASSISTANT_LIMIT = 2_500;
const TOOL_LIMIT = 12;

export interface Turn {
  readonly userText: string;
  readonly assistantText: string;
  readonly toolNames: readonly string[];
  readonly interrupted?: boolean;
}

function compact(text: string, limit: number): string {
  const safe = redactSecrets(text);
  if (safe.length <= limit) {
    return safe;
  }
  let clipped = "";
  for (const character of safe) {
    if (clipped.length + character.length > limit) {
      break;
    }
    clipped += character;
  }
  return clipped;
}

export function renderHandoff(turns: readonly Turn[]): string {
  return turns.map(turn => [
    "User: " + turn.userText,
    "Assistant: " + turn.assistantText,
    turn.toolNames.length ? "Tools: " + turn.toolNames.join(", ") : "",
    turn.interrupted ? "Previous turn stopped mid-way. Check prior work before repeating tool calls." : "",
  ].filter(Boolean).join("\n")).join("\n\n");
}

export function appendTurn(turns: readonly Turn[], turn: Turn): readonly Turn[] {
  const next = {
    userText: compact(turn.userText, USER_LIMIT),
    assistantText: compact(turn.assistantText, ASSISTANT_LIMIT),
    toolNames: [...new Set(turn.toolNames)].slice(0, TOOL_LIMIT).map(name => compact(name, 64)),
    interrupted: turn.interrupted,
  };
  const result = [...turns, next];
  while (renderHandoff(result).length > MAX_HANDOFF_CHARS) {
    result.shift();
  }
  return result;
}

export function injectHandoffContext(params: Frame, handoff: string): Frame {
  const blocks: unknown[] = Array.isArray(params.prompt) ? [...params.prompt] : [];
  const index = blocks.findIndex(block => record(block).type === "text");
  const prefix = "[Session Handoff]\n" + compact(handoff, MAX_HANDOFF_CHARS) + "\n[/Session Handoff]\n\n";
  if (index < 0) {
    blocks.unshift({ type: "text", text: prefix });
  } else {
    const block = record(blocks[index]);
    blocks[index] = { ...block, text: prefix + (stringValue(block.text) ?? "") };
  }
  return { ...params, prompt: blocks };
}

export function turnEffects(frame: Frame) {
  const kind = record(record(frame.params).update).sessionUpdate;
  const tool = kind === "tool_call" || kind === "tool_call_update";
  const agentRequest = frame.method !== undefined && frame.id !== undefined;
  return {
    sawToolCall: tool || agentRequest || frame.method === "session/request_permission" ||
      frame.method === "fs/write_text_file" || frame.method === "terminal/create",
    emittedOutputToClient: tool || agentRequest || kind === "plan" || kind === "agent_message_chunk" || kind === "agent_thought_chunk",
  };
}

const EXECUTOR = /(?:^|\n)\s*(?:⚠️?\s*)?agent executor error\s*:/iu;
const LIMIT_MODIFIERS = [
  "individual", "personal", "account", "team", "organization", "org",
  "workspace", "user", "daily", "weekly", "hourly", "five hour", "5 hour",
  "5hour", "5h", "third party", "3p", "gemini", "claude", "gpt", "model", "api",
] as const;
const LIMIT_NOUN_STATES = [
  { noun: "quota", states: ["exhausted", "exceeded", "reached"] },
  { noun: "usage limit", states: ["exceeded", "reached", "exhausted", "hit", "error"] },
] as const;
const RATE_LIMIT_STATES = ["exceeded", "reached", "exhausted", "error", "hit"] as const;
const HIT_LIMIT_LEADS = ["you've hit your ", "you have hit your "] as const;
const STATUS_SUFFIXES = ["quota", "rate", "too many", "resource", "usage", "error"] as const;
const MAX_LIMIT_MODIFIERS = 3;
const MAX_MODIFIER_PREFIX_LENGTH = 96;
const MODIFIER_RE = LIMIT_MODIFIERS.join("|");
const QUOTA_ERROR = new RegExp(
  `^(?:(?:(?:${MODIFIER_RE}) ){0,${MAX_LIMIT_MODIFIERS}}quota ?(?:exhausted|exceeded|reached)|resource ?exhausted|too many requests|you(?:'ve| have)? hit your .*limit)\\b`,
  "iu",
);
const LIMIT_ERROR = new RegExp(
  `^(?:rate ?limit(?:ed)?(?: (?:exceeded|reached|exhausted|error|hit)\\b|\\s*[:.!]|\\s*$)|(?:(?:${MODIFIER_RE}) ){0,${MAX_LIMIT_MODIFIERS}}usage limit (?:exceeded|reached|exhausted|hit|error)\\b)`,
  "iu",
);
const STATUS_ERROR = /^429(?:\s*[:.!,]|\s*$|\s+(?:quota|rate|too many|resource|usage|error\b))/iu;
const STATIC_DIAGNOSTIC_PREFIXES = [
  "agent executor error:",
  "error:",
  "http:",
  "http 429",
  "resource exhausted",
  "too many requests",
  "rate limit",
  "rate limited",
  "429",
] as const;

function stripDiagnosticLead(text: string): string {
  return text.trimStart().replace(/^⚠️?\s*/u, "").replace(/^(?:error|http)[: ]+/iu, "");
}

function normalizeDiagnosticText(text: string): string {
  return stripDiagnosticLead(text).replace(/[ _-]+/g, " ");
}

function isDiagnostic(text: string): boolean {
  const message = normalizeDiagnosticText(text);
  return EXECUTOR.test(text) || QUOTA_ERROR.test(message) || LIMIT_ERROR.test(message) || STATUS_ERROR.test(message);
}

function matchModifierLimitPrefix(input: string, modifiersLeft: number): boolean {
  if (input.length === 0 || LIMIT_NOUN_STATES.some(({ noun }) => noun.startsWith(input))) {
    return true;
  }
  for (const { noun, states } of LIMIT_NOUN_STATES) {
    const nounWithSpace = `${noun} `;
    if (input.startsWith(nounWithSpace)) {
      const rest = input.slice(nounWithSpace.length);
      return rest.length === 0 || states.some(state => state.startsWith(rest));
    }
  }
  if (modifiersLeft === 0) {
    return false;
  }
  for (const modifier of LIMIT_MODIFIERS) {
    if (modifier.startsWith(input)) {
      return true;
    }
    const withSpace = `${modifier} `;
    if (input.startsWith(withSpace) && matchModifierLimitPrefix(input.slice(withSpace.length), modifiersLeft - 1)) {
      return true;
    }
  }
  return false;
}

function matchHitLimitPrefix(prefix: string): boolean {
  for (const lead of HIT_LIMIT_LEADS) {
    if (lead.startsWith(prefix)) {
      return true;
    }
    if (prefix.startsWith(lead)) {
      const rest = prefix.slice(lead.length);
      return rest.length === 0 || ["limit", ...LIMIT_MODIFIERS.map(modifier => `${modifier} limit`)]
        .some(target => target.startsWith(rest));
    }
  }
  return false;
}

function matchRateOrStatusPrefix(prefix: string): boolean {
  for (const lead of ["rate limit ", "rate limited "]) {
    if (prefix.startsWith(lead)) {
      const rest = prefix.slice(lead.length);
      return rest.length === 0 || RATE_LIMIT_STATES.some(state => state.startsWith(rest));
    }
  }
  if (prefix.startsWith("429 ")) {
    const rest = prefix.slice(4);
    return rest.length === 0 || STATUS_SUFFIXES.some(suffix => suffix.startsWith(rest));
  }
  return false;
}

export function possibleDiagnostic(text: string): boolean {
  if (isDiagnostic(text)) {
    return true;
  }
  const prefix = normalizeDiagnosticText(text).toLowerCase();
  if (STATIC_DIAGNOSTIC_PREFIXES.some(start => start.startsWith(prefix))) {
    return true;
  }
  if (matchRateOrStatusPrefix(prefix) || matchHitLimitPrefix(prefix)) {
    return true;
  }
  return prefix.length <= MAX_MODIFIER_PREFIX_LENGTH && matchModifierLimitPrefix(prefix, MAX_LIMIT_MODIFIERS);
}

export function classifyAcpTurnFailure(input: {
  readonly error?: unknown;
  readonly endTurnText?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}): AgyErrorClassification | undefined {
  if (input.error !== undefined) {
    const error = record(input.error);
    const message = [error.code, error.message ?? stringValue(input.error), JSON.stringify(error.data)].join(" ");
    return classifyAgyError(message.trim());
  }
  if (input.stderr !== undefined) {
    return classifyAgyError(input.stderr, input.exitCode);
  }
  const text = input.endTurnText ?? "";
  if (!isDiagnostic(text)) {
    return undefined;
  }
  const classification = classifyAgyError(text);
  const explicitLead = EXECUTOR.test(text) || /^\s*⚠/u.test(text);
  return classification.kind === "tos_violation" && !explicitLead ? undefined : classification;
}

export function decideFailoverAction(input: {
  readonly classification: AgyErrorClassification;
  readonly sawToolCall: boolean;
  readonly emittedOutputToClient: boolean;
  readonly hopCount: number;
  readonly maxHops: number;
}): "none" | "retry_turn" | "swap_for_next_turn" {
  if (!failoverEligibleForKind(input.classification.kind) || input.hopCount >= input.maxHops) {
    return "none";
  }
  return input.sawToolCall || input.emittedOutputToClient ? "swap_for_next_turn" : "retry_turn";
}
