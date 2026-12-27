import type { AgyStreamState, AgyUsage } from "./openai-format.js";

export interface OpenAiUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens: number;
  readonly prompt_tokens_details: { readonly cached_tokens: number };
  readonly completion_tokens_details: { readonly reasoning_tokens: number };
}

export function toOpenAiUsage(usage: AgyUsage): OpenAiUsage {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
    completion_tokens_details: { reasoning_tokens: usage.thinkingTokens },
  };
}

function sseData(payload: unknown): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

export const SSE_DONE = sseData("[DONE]");

interface ChunkChoice {
  readonly index: 0;
  readonly delta: { readonly role?: "assistant"; readonly content?: string };
  readonly finish_reason: string | null;
}

function streamChunk(
  id: string,
  created: number,
  model: string,
  delta: ChunkChoice["delta"],
  finishReason: string | null,
  usage: OpenAiUsage | null = null,
): Record<string, unknown> {
  const chunk: Record<string, unknown> = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason } satisfies ChunkChoice],
  };
  if (usage !== null) {
    chunk.usage = usage;
  }
  return chunk;
}

export function buildRoleSse(id: string, created: number, model: string): string {
  return sseData(streamChunk(id, created, model, { role: "assistant" }, null));
}

export function buildDeltaSse(id: string, created: number, model: string, text: string): string {
  return sseData(streamChunk(id, created, model, { content: text }, null));
}

export function buildFinishSse(
  id: string,
  created: number,
  model: string,
  finishReason: "stop" | "error",
  usage: AgyUsage,
): string {
  return sseData(streamChunk(id, created, model, {}, finishReason, toOpenAiUsage(usage)));
}

export function buildErrorSse(message: string, code: string): string {
  return sseData({ error: { message, type: "upstream_error", code, param: null } });
}

export function buildCompletionResponse(input: {
  readonly id: string;
  readonly created: number;
  readonly model: string;
  readonly state: AgyStreamState;
}): Record<string, unknown> {
  const content = input.state.text.length > 0 ? input.state.text : (input.state.resultResponse ?? "");
  const finishReason = input.state.errorMessage !== null ? "error" : "stop";
  return {
    id: input.id,
    object: "chat.completion",
    created: input.created,
    model: input.model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
    usage: toOpenAiUsage(input.state.usage),
  };
}
