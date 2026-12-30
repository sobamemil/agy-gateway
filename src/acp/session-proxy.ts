import { createInterface, type Interface } from "node:readline";
import { redactAndTrim, redactedErrorMessage } from "../core/redact.js";
import { MAX_FAILOVER_HOPS, type AgyErrorClassification } from "../core/types.js";
import { AcpChild, guardPipe, writeLine, type ProxyOptions } from "./child.js";
import {
  appendTurn, classifyAcpTurnFailure, decideFailoverAction, injectHandoffContext, possibleDiagnostic, record, renderHandoff,
  rewriteAgentMessageSessionId, rewriteClientMessageSessionId, trackSession, turnEffects,
  type Frame, type SessionState, type Turn,
} from "./failover-core.js";
import { createAcpResponseNormalizer, MAX_TRACKED_REQUEST_IDS, parseJsonRecord } from "./protocol-normalize.js";
import { isSafeConversationId } from "./selection.js";

export type { ProxyOptions } from "./child.js";

const NOTICE = "Switched to another account. Ready to continue on your next prompt.";
const TRACKED_METHODS = new Set(["initialize", "session/new", "session/load", "session/set_config_option",
  "session/set_model", "session/set_mode"]);
const MAX_CAPTURE = 8192;

function releaseStdinForExit(): void {
  process.stdin.pause();
  if ("unref" in process.stdin && typeof process.stdin.unref === "function") {
    process.stdin.unref();
  }
}

function replyError(id: unknown, message: string, code = -32603): Frame {
  return { jsonrpc: "2.0", id, error: { code, message: redactAndTrim(message, 600) } };
}

function forward(line: string, source?: NodeJS.ReadableStream): void {
  writeLine(process.stdout, line, source);
}

function promptText(params: Frame): string {
  const blocks: unknown[] = Array.isArray(params.prompt) ? params.prompt : [];
  return blocks.map(record).filter(block => block.type === "text" && typeof block.text === "string")
    .map(block => block.text).join("\n");
}

interface Failure {
  readonly classification: AgyErrorClassification;
  readonly response: Frame;
  readonly action: "retry_turn" | "swap_for_next_turn";
}

type ProxyEvent =
  | { readonly kind: "failover"; readonly failure: Failure }
  | { readonly kind: "load"; readonly frame: Frame; readonly line: string };

class Prompt {
  readonly excluded: string[] = [];
  readonly tools = new Set<string>();
  readonly cancel = new AbortController();
  emittedOutputToClient = false;
  sawToolCall = false;
  awaitingPostToolBoundary = false;
  assistantText = "";
  held: string[] = [];
  diagnostic = "";

  constructor(readonly request: Frame) {}

  observe(frame: Frame, line: string): boolean {
    const update = record(record(frame.params).update);
    const content = record(update.content);
    const text = update.sessionUpdate === "agent_message_chunk" && typeof content.text === "string"
      ? content.text
      : undefined;
    if (text !== undefined) {
      const candidate = this.diagnostic + text;
      const boundary = !this.emittedOutputToClient || this.awaitingPostToolBoundary || candidate.trimStart().startsWith("⚠");
      if (boundary && candidate.length < MAX_CAPTURE && this.held.length < 64 && possibleDiagnostic(candidate)) {
        this.held.push(line);
        this.diagnostic = candidate;
        return false;
      }
      if (this.assistantText.length < MAX_CAPTURE) {
        const combined = this.assistantText + candidate;
        this.assistantText = combined.length > MAX_CAPTURE ? redactAndTrim(combined, MAX_CAPTURE) : combined;
      }
    }
    const effects = turnEffects(frame);
    if (effects.emittedOutputToClient || effects.sawToolCall) {
      this.flush();
    }
    if (effects.sawToolCall) {
      this.awaitingPostToolBoundary = true;
    } else if (text !== undefined && text.length > 0) {
      this.awaitingPostToolBoundary = text.endsWith("\n");
    }
    this.sawToolCall ||= effects.sawToolCall;
    this.emittedOutputToClient ||= effects.emittedOutputToClient;
    if (effects.sawToolCall && this.tools.size < 12) {
      const name = update.kind ?? update.name;
      this.tools.add(typeof name === "string" ? redactAndTrim(name, 64) : "tool");
    }
    return true;
  }

  flush(): void {
    for (const line of this.held) {
      forward(line);
    }
    this.held = [];
    this.diagnostic = "";
  }

  summary(interrupted: boolean): Turn {
    return { userText: promptText(record(this.request.params)), assistantText: this.assistantText,
      toolNames: [...this.tools], interrupted };
  }
}

class SessionProxy {
  private child!: AcpChild;
  private readonly shutdown = new AbortController();
  private readonly normalizer;
  private readonly pending = new Map<unknown, Frame>();
  private readonly queuedLines: string[] = [];
  private state: SessionState = {};
  private history: readonly Turn[] = [];
  private pendingHandoff = false;
  private turn?: Prompt;
  private input?: Interface;
  private stdinClosed = false;
  private loading = false;
  private changing = false;
  private initWaiter?: PromiseWithResolvers<void>;
  private change = Promise.withResolvers<ProxyEvent>();

  constructor(private readonly options: ProxyOptions) {
    this.normalizer = createAcpResponseNormalizer({ keepLegacyModels: options.legacyModels });
  }

  async run(): Promise<number> {
    const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM"] :
      ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
    const handlers = signals.map(signal => {
      const handler = () => {
        this.shutdown.abort();
        this.child?.stop(signal);
      };
      process.on(signal, handler);
      return { signal, handler };
    });
    try {
      guardPipe(process.stdout, "stdout");
      this.child = await this.open([], this.shutdown.signal);
      this.input = createInterface({ input: process.stdin, terminal: false });
      this.input.on("line", line => this.clientLine(line));
      this.input.on("error", () => this.child.stop());
      this.input.on("close", () => {
        this.stdinClosed = true;
        if (!this.changing && !this.loading && this.queuedLines.length === 0) {
          this.child.process.stdin?.end();
        }
      });
      return await this.proxyTurns();
    } catch (error) {
      this.child?.stop();
      if (this.child) {
        await this.child.finish(true);
      }
      process.stderr.write(`[agy-gateway-acp] ${redactedErrorMessage(error)}\n`);
      return this.shutdown.signal.aborted ? 130 : 1;
    } finally {
      this.input?.close();
      releaseStdinForExit();
      for (const { signal, handler } of handlers) {
        process.off(signal, handler);
      }
    }
  }

  private open(excluded: readonly string[], signal: AbortSignal): Promise<AcpChild> {
    return AcpChild.open(this.options, excluded, this.state.currentModel, signal, (line, child) => this.agentLine(line, child));
  }

  private shouldResolveSessionLoad(frame: Frame): boolean {
    const sessionId = record(frame.params).sessionId;
    if (typeof sessionId !== "string" || !isSafeConversationId(sessionId)) {
      return false;
    }
    if (sessionId === this.state.virtualSessionId && this.state.activeChildSessionId !== undefined) {
      return false;
    }
    return true;
  }

  private clientLine(line: string): void {
    const frame = parseJsonRecord(line);
    const sessionId = record(frame?.params).sessionId;
    if (frame?.method === "session/cancel" && this.turn && sessionId === record(this.turn.request.params).sessionId) {
      this.turn.cancel.abort();
    }
    if (this.loading) {
      this.queuedLines.push(line);
      return;
    }
    if (this.changing) {
      if (frame?.id !== undefined && frame.method) {
        forward(JSON.stringify(replyError(frame.id, "Account switch in progress.")));
      }
      return;
    }
    if (!frame) {
      this.child.send(line);
      return;
    }
    if (frame.method === "session/load" && this.shouldResolveSessionLoad(frame)) {
      this.loading = true;
      this.change.resolve({ kind: "load", frame, line });
      return;
    }
    this.dispatchClientFrame(frame, line);
  }

  private dispatchClientFrame(frame: Frame, line: string): void {
    this.normalizer.trackClientLine(line);
    if (typeof frame.method === "string" && TRACKED_METHODS.has(frame.method) && frame.id !== undefined) {
      if (this.pending.size >= MAX_TRACKED_REQUEST_IDS) {
        this.pending.delete(this.pending.keys().next().value);
      }
      this.pending.set(frame.id, frame);
    }
    if (frame.method === "session/prompt" && frame.id !== undefined) {
      if (this.turn) {
        forward(JSON.stringify(replyError(frame.id, "A prompt is already running.")));
        return;
      }
      this.turn = new Prompt(frame);
      this.sendPrompt(frame);
      return;
    }
    const mapped = rewriteClientMessageSessionId(frame, this.state);
    this.child.send(mapped === frame ? line : JSON.stringify(mapped));
  }

  private sendPrompt(frame: Frame): void {
    const params = record(frame.params);
    const inject = this.pendingHandoff && params.sessionId === this.state.virtualSessionId;
    const request = inject ? { ...frame, params: injectHandoffContext(params, renderHandoff(this.history)) } : frame;
    if (inject) {
      this.pendingHandoff = false;
    }
    this.child.resetDiagnostics();
    this.child.startTurn(frame.id);
    this.child.send(JSON.stringify(rewriteClientMessageSessionId(request, this.state)));
  }

  private hasPendingInitialize(): boolean {
    for (const frame of this.pending.values()) {
      if (frame.method === "initialize") {
        return true;
      }
    }
    return false;
  }

  private async waitForPendingInitialize(): Promise<void> {
    if (!this.hasPendingInitialize()) {
      return;
    }
    const waiter = Promise.withResolvers<void>();
    this.initWaiter = waiter;
    const onAbort = () => waiter.resolve();
    this.shutdown.signal.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([waiter.promise, this.child.closed]);
    } finally {
      this.shutdown.signal.removeEventListener("abort", onAbort);
      if (this.initWaiter === waiter) {
        this.initWaiter = undefined;
      }
    }
  }

  private agentLine(raw: string, source: AcpChild): void {
    if (source !== this.child || this.changing) {
      return;
    }
    const line = this.normalizer.normalizeAgentLine(raw);
    const frame = parseJsonRecord(line);
    if (!frame) {
      forward(line);
      return;
    }
    const pending = frame.method === undefined ? this.pending.get(frame.id) : undefined;
    if (pending) {
      this.pending.delete(frame.id);
      if (!frame.error) {
        const next = trackSession(this.state, pending, record(frame.result));
        if (next.virtualSessionId !== this.state.virtualSessionId) {
          this.history = [];
          this.pendingHandoff = false;
        }
        this.state = next;
      }
      if (pending.method === "initialize" && !this.hasPendingInitialize()) {
        this.initWaiter?.resolve();
        this.initWaiter = undefined;
      }
    }
    const mapped = rewriteAgentMessageSessionId(frame, this.state);
    const output = mapped === frame ? line : JSON.stringify(mapped);
    if (mapped.method === "session/update" && record(mapped.params).sessionId === this.state.virtualSessionId) {
      this.state = trackSession(this.state, mapped);
    }
    const turn = this.turn;
    if (turn && mapped.method === undefined && mapped.id === turn.request.id) {
      this.child.endTurn(mapped.id);
      if (!this.options.failover) {
        this.turn = undefined;
        forward(output, this.child.process.stdout ?? undefined);
        return;
      }
      const result = record(mapped.result);
      const text = typeof result.text === "string" && result.text ? result.text : turn.diagnostic;
      const failure = classifyAcpTurnFailure({
        error: mapped.error, endTurnText: result.stopReason === "end_turn" ? text : undefined,
      });
      if (failure && this.handleFailure(turn, failure, mapped)) {
        return;
      }
      if (!failure && turn.diagnostic) {
        turn.assistantText += turn.diagnostic;
      }
      turn.flush();
      if (!failure && !turn.cancel.signal.aborted && record(turn.request.params).sessionId === this.state.virtualSessionId) {
        this.history = appendTurn(this.history, turn.summary(false));
      }
      this.turn = undefined;
    } else if (turn && this.options.failover && !turn.observe(mapped, output)) {
      return;
    }
    forward(output, this.child.process.stdout ?? undefined);
  }

  private handleFailure(turn: Prompt, classification: AgyErrorClassification, response: Frame): boolean {
    if (!this.options.failover || this.loading || turn.cancel.signal.aborted || this.shutdown.signal.aborted) {
      return false;
    }
    const action = decideFailoverAction({ classification, sawToolCall: turn.sawToolCall,
      emittedOutputToClient: turn.emittedOutputToClient, hopCount: turn.excluded.length, maxHops: MAX_FAILOVER_HOPS });
    if (action === "none" || !this.state.virtualSessionId || !this.state.sessionNewParams ||
        record(turn.request.params).sessionId !== this.state.virtualSessionId) {
      void this.child.report(classification, this.state.currentModel, turn.excluded.length, false);
      return false;
    }
    for (const id of this.pending.keys()) {
      forward(JSON.stringify(replyError(id, "Request interrupted by account switch.")));
    }
    this.pending.clear();
    this.changing = true;
    this.change.resolve({ kind: "failover", failure: { classification, response, action } });
    return true;
  }

  private async activateLoadedChild(newChild: AcpChild, frame: Frame, line: string): Promise<void> {
    if (this.turn) {
      newChild.stop();
      await newChild.finish(true);
      if (frame.id !== undefined) {
        forward(JSON.stringify(replyError(frame.id, "Cannot switch accounts for session/load while a prompt is running.")));
      }
      return;
    }
    try {
      if (this.state.initializeParams !== undefined) {
        await newChild.initializeOnly(this.state.initializeParams, this.shutdown.signal);
      }
      this.shutdown.signal.throwIfAborted();
    } catch (error) {
      newChild.stop();
      await newChild.finish(true);
      if (!this.shutdown.signal.aborted && frame.id !== undefined) {
        forward(JSON.stringify(replyError(frame.id, "Account switch for session/load failed. " + redactedErrorMessage(error))));
      }
      return;
    }
    const oldChild = this.child;
    this.changing = true;
    for (const id of this.pending.keys()) {
      forward(JSON.stringify(replyError(id, "Request interrupted by account switch.")));
    }
    this.pending.clear();
    this.child = newChild;
    this.state = this.state.initializeParams ? { initializeParams: this.state.initializeParams } : {};
    this.history = [];
    this.pendingHandoff = false;
    oldChild.stop();
    await oldChild.finish(true);
    this.changing = false;
    this.dispatchClientFrame(frame, line);
  }

  private async handleSessionLoad(frame: Frame, line: string): Promise<void> {
    try {
      await this.waitForPendingInitialize();
      if (this.shutdown.signal.aborted || this.child.process.exitCode !== null || this.child.process.signalCode !== null) {
        return;
      }
      let resolved;
      try {
        resolved = await AcpChild.openForSessionLoad(
          this.options,
          String(record(frame.params).sessionId),
          this.child.accountId,
          this.state.currentModel,
          this.shutdown.signal,
          (raw, child) => this.agentLine(raw, child),
        );
      } catch (error) {
        if (!this.shutdown.signal.aborted && frame.id !== undefined) {
          forward(JSON.stringify(replyError(frame.id, "Failed to route session/load. " + redactedErrorMessage(error))));
        }
        return;
      }
      if (resolved.kind === "current") {
        this.dispatchClientFrame(frame, line);
      } else if (resolved.kind === "rejected") {
        if (frame.id !== undefined) {
          forward(JSON.stringify(replyError(frame.id, resolved.detail)));
        }
      } else {
        await this.activateLoadedChild(resolved.child, frame, line);
      }
    } finally {
      this.changing = false;
      this.change = Promise.withResolvers<ProxyEvent>();
      this.loading = false;
      if (!this.shutdown.signal.aborted) {
        while (this.queuedLines.length > 0 && !this.loading && !this.changing) {
          const next = this.queuedLines.shift();
          if (next !== undefined) {
            this.clientLine(next);
          }
        }
        if (this.stdinClosed && !this.loading && !this.changing && this.queuedLines.length === 0) {
          this.child.process.stdin?.end();
        }
      }
    }
  }

  private async proxyTurns(): Promise<number> {
    for (;;) {
      const outcome = await Promise.race([this.change.promise, this.child.closed]);
      const turn = this.turn;
      if (typeof outcome === "number") {
        this.child.endTurn();
        if (this.options.failover && turn && this.state.virtualSessionId && !this.shutdown.signal.aborted) {
          const failure = classifyAcpTurnFailure({ stderr: this.child.stderr(), exitCode: outcome });
          const response = replyError(turn.request.id, failure?.summary ?? "Agent exited during prompt.");
          if (failure && this.handleFailure(turn, failure, response)) {
            continue;
          }
          forward(JSON.stringify(response));
        }
        return this.child.finish();
      }
      if (outcome.kind === "load") {
        await this.handleSessionLoad(outcome.frame, outcome.line);
        continue;
      }
      if (!turn || !await this.switchAccount(turn, outcome.failure)) {
        if (turn?.cancel.signal.aborted) {
          return 0;
        }
        return this.shutdown.signal.aborted ? 130 : 1;
      }
    }
  }

  private async switchAccount(turn: Prompt, failure: Failure): Promise<boolean> {
    const signal = AbortSignal.any([this.shutdown.signal, turn.cancel.signal]);
    await this.child.report(failure.classification, this.state.currentModel, turn.excluded.length + 1, true);
    turn.excluded.push(this.child.accountId);
    this.child.stop();
    await this.child.finish();
    try {
      this.child = await this.open(turn.excluded, signal);
      const activeChildSessionId = await this.child.bootstrap(this.state, signal);
      signal.throwIfAborted();
      this.state = { ...this.state, activeChildSessionId };
    } catch (error) {
      this.child.stop();
      await this.child.finish(!this.shutdown.signal.aborted);
      const response = turn.cancel.signal.aborted ?
        { jsonrpc: "2.0", id: turn.request.id, result: { stopReason: "cancelled" } } :
        replyError(turn.request.id, "Account switch failed. " + redactedErrorMessage(error));
      forward(JSON.stringify(response));
      return false;
    }
    this.changing = false;
    this.change = Promise.withResolvers<ProxyEvent>();
    this.pendingHandoff = true;
    if (failure.action === "retry_turn") {
      turn.held = [];
      turn.diagnostic = "";
      turn.assistantText = "";
      this.sendPrompt(turn.request);
    } else {
      this.history = appendTurn(this.history, turn.summary(true));
      this.turn = undefined;
      this.notifySwitch(failure);
    }
    if (this.stdinClosed) {
      this.child.process.stdin?.end();
    }
    return true;
  }

  private notifySwitch(failure: Failure): void {
    if (failure.response.error) {
      const { code, message } = record(failure.response.error);
      const text = typeof message === "string" ? message : failure.classification.summary;
      forward(JSON.stringify(replyError(failure.response.id, redactAndTrim(text, 400) + " " + NOTICE,
        typeof code === "number" ? code : -32603)));
      return;
    }
    forward(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: this.state.virtualSessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n" + NOTICE } },
    } }));
    forward(JSON.stringify(failure.response));
  }
}

export function runSessionProxy(options: ProxyOptions): Promise<number> {
  return new SessionProxy(options).run();
}
