export {
  isIgnorablePipeError,
  MAX_LINE_BYTES,
  pipeNdjsonStream,
  type PipeNdjsonOptions,
} from "./ndjson-pipe.js";

export const MAX_TRACKED_REQUEST_IDS = 256;

const SESSION_MODEL_METHODS: ReadonlySet<string> = new Set(["session/new", "session/load"]);

export interface AcpResponseNormalizerOptions {
  readonly keepLegacyModels?: boolean;
}

export interface AcpResponseNormalizer {
  readonly trackClientLine: (line: string) => void;
  readonly normalizeAgentLine: (line: string) => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isValidRequestId(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

export function parseJsonRecord(line: string): Record<string, unknown> | undefined {
  if (!line.includes("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function hasModelConfigOption(configOptions: unknown): boolean {
  if (!Array.isArray(configOptions)) {
    return false;
  }
  return configOptions.some(
    (entry) =>
      isRecord(entry) &&
      entry.category === "model" &&
      entry.type === "select" &&
      Array.isArray(entry.options) &&
      entry.options.length > 0,
  );
}

function trackRequestId(trackedIds: Set<string | number>, id: string | number): void {
  if (trackedIds.has(id)) {
    return;
  }
  while (trackedIds.size >= MAX_TRACKED_REQUEST_IDS) {
    const oldest = trackedIds.values().next();
    if (oldest.done) {
      break;
    }
    trackedIds.delete(oldest.value);
  }
  trackedIds.add(id);
}

export function createAcpResponseNormalizer(options: AcpResponseNormalizerOptions = {}): AcpResponseNormalizer {
  const keepLegacyModels = options.keepLegacyModels === true;
  const trackedIds = new Set<string | number>();

  function trackClientLine(line: string): void {
    if (keepLegacyModels) {
      return;
    }
    const record = parseJsonRecord(line);
    if (record === undefined) {
      return;
    }
    if (typeof record.method !== "string" || !SESSION_MODEL_METHODS.has(record.method)) {
      return;
    }
    if (!isValidRequestId(record.id)) {
      return;
    }
    trackRequestId(trackedIds, record.id);
  }

  function normalizeAgentLine(line: string): string {
    if (keepLegacyModels || trackedIds.size === 0) {
      return line;
    }
    const record = parseJsonRecord(line);
    if (record === undefined || !isValidRequestId(record.id) || !trackedIds.has(record.id)) {
      return line;
    }
    if (hasOwn(record, "method")) {
      return line;
    }
    trackedIds.delete(record.id);
    if (!hasOwn(record, "result") || !isRecord(record.result)) {
      return line;
    }
    if (!hasModelConfigOption(record.result.configOptions) || !hasOwn(record.result, "models")) {
      return line;
    }
    const { models: _omittedModels, ...normalizedResult } = record.result;
    return JSON.stringify({ ...record, result: normalizedResult });
  }

  return { trackClientLine, normalizeAgentLine };
}
