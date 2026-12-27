import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export const MAX_LINE_BYTES = 16 * 1024 * 1024;

const IGNORABLE_PIPE_ERROR_CODES: ReadonlySet<string> = new Set(["EPIPE", "ERR_STREAM_DESTROYED", "ECONNRESET"]);

export interface PipeNdjsonOptions {
  readonly endTarget?: boolean;
  readonly maxLineBytes?: number;
  readonly signal?: AbortSignal;
}

interface LineParserState {
  bufferedLine: string;
  bufferedBytes: number;
  passthrough: boolean;
}

export function isIgnorablePipeError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return typeof error.code === "string" && IGNORABLE_PIPE_ERROR_CODES.has(error.code);
}

function transformLineWithEnding(line: string, ending: string, onLine: (line: string) => string): string {
  const hasCarriageReturn = line.endsWith("\r");
  const content = hasCarriageReturn ? line.slice(0, -1) : line;
  const suffix = hasCarriageReturn ? `\r${ending}` : ending;
  return `${onLine(content)}${suffix}`;
}

function consumeTextLines(
  text: string,
  state: LineParserState,
  maxLineBytes: number,
  onLine: (line: string) => string,
  writeSafe: (data: string) => boolean,
  isSettled: () => boolean,
): boolean {
  let ok = true;
  let cursor = 0;
  while (cursor < text.length && !isSettled()) {
    const newlineIndex = text.indexOf("\n", cursor);
    if (newlineIndex === -1) {
      const tail = text.slice(cursor);
      if (state.passthrough) {
        ok = writeSafe(tail) && ok;
        break;
      }
      state.bufferedLine += tail;
      state.bufferedBytes += Buffer.byteLength(tail, "utf8");
      if (state.bufferedBytes > maxLineBytes) {
        ok = writeSafe(state.bufferedLine) && ok;
        state.bufferedLine = "";
        state.bufferedBytes = 0;
        state.passthrough = true;
      }
      break;
    }
    const segment = text.slice(cursor, newlineIndex);
    cursor = newlineIndex + 1;
    if (state.passthrough) {
      ok = writeSafe(`${segment}\n`) && ok;
      state.passthrough = false;
      continue;
    }
    const candidateBytes = state.bufferedBytes + Buffer.byteLength(segment, "utf8");
    const fullLine = `${state.bufferedLine}${segment}`;
    state.bufferedLine = "";
    state.bufferedBytes = 0;
    const output = candidateBytes > maxLineBytes ? `${fullLine}\n` : transformLineWithEnding(fullLine, "\n", onLine);
    ok = writeSafe(output) && ok;
  }
  return ok;
}

function finalizeTarget(target: Writable, endTarget: boolean, settle: () => void): void {
  if (target.destroyed) {
    settle();
    return;
  }
  if (endTarget) {
    if (target.writableEnded) {
      settle();
      return;
    }
    target.once("finish", settle);
    target.end();
    return;
  }
  if (target.writableNeedDrain) {
    target.once("drain", settle);
    return;
  }
  settle();
}

export function pipeNdjsonStream(
  source: Readable,
  target: Writable,
  onLine: (line: string) => string,
  options: PipeNdjsonOptions = {},
): Promise<void> {
  const endTarget = options.endTarget === true;
  const maxLineBytes = options.maxLineBytes ?? MAX_LINE_BYTES;
  const signal = options.signal;
  const decoder = new StringDecoder("utf8");
  const state: LineParserState = { bufferedLine: "", bufferedBytes: 0, passthrough: false };

  return new Promise<void>((resolve, reject) => {
    let waitingDrain = false;
    let sourceEnded = false;
    let finishing = false;
    let settled = false;

    const cleanup = (): void => {
      source.off("data", onData);
      source.off("end", onEnd);
      source.off("error", onPipeError);
      source.pause();
      target.off("drain", onDrain);
      target.off("close", onTargetClose);
      target.off("error", onPipeError);
      signal?.removeEventListener("abort", onAbort);
    };
    const settle = (error?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
    const writeSafe = (text: string): boolean => {
      if (settled || text.length === 0 || target.destroyed || target.writableEnded) {
        return true;
      }
      try {
        return target.write(text, "utf8");
      } catch (error) {
        settle(isIgnorablePipeError(error) ? undefined : error);
        return true;
      }
    };
    const finishStream = (): void => {
      if (settled || finishing) {
        return;
      }
      finishing = true;
      const tail = `${state.bufferedLine}${decoder.end()}`;
      state.bufferedLine = "";
      state.bufferedBytes = 0;
      if (tail.length > 0) {
        writeSafe(state.passthrough ? tail : transformLineWithEnding(tail, "", onLine));
      }
      if (settled) {
        return;
      }
      finalizeTarget(target, endTarget, () => settle());
    };
    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const ok = consumeTextLines(decoder.write(buffer), state, maxLineBytes, onLine, writeSafe, () => settled);
      if (!ok && !settled && !waitingDrain) {
        waitingDrain = true;
        source.pause();
        target.once("drain", onDrain);
      }
    };
    const onDrain = (): void => {
      waitingDrain = false;
      if (settled) {
        return;
      }
      if (sourceEnded) {
        finishStream();
      } else {
        source.resume();
      }
    };
    const onEnd = (): void => {
      sourceEnded = true;
      if (!waitingDrain) {
        finishStream();
      }
    };
    const onPipeError = (error: unknown): void => {
      settle(isIgnorablePipeError(error) ? undefined : error);
    };
    const onTargetClose = (): void => settle();
    const onAbort = (): void => {
      settle();
    };
    if (signal?.aborted) {
      settle();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    source.on("data", onData);
    source.once("end", onEnd);
    source.once("error", onPipeError);
    target.once("error", onPipeError);
    target.once("close", onTargetClose);
  });
}
