import type { ModelFamily } from "./contracts.js";
import { JsonBytes, type Span } from "./json-scan.js";
import { modelFamily } from "./quota.js";

// Anthropic prompt caching facts this module relies on (Anthropic's prompt-caching guide, as
// bundled with Claude Code 2.1.287):
// - A breakpoint is a `cache_control` object on a tools, system or messages block, or the
//   top-level automatic `cache_control`. Its `ttl` is "5m" (the default) or "1h".
// - An entry's lifetime is measured from the start of the request that writes or reads it, and a
//   read refreshes the timer at no extra cost.

export type CacheTtl = "5m" | "1h";

export const CACHE_TTL_MS: Record<CacheTtl, number> = {
  "5m": 5 * 60_000,
  "1h": 60 * 60_000,
};

export interface ClaudeRequestShape {
  model: string | null;
  family: ModelFamily;
  // TTL of the last breakpoint in render order (tools, system, messages, then the automatic
  // breakpoint). It governs the entry that covers the whole cached prefix. null: no breakpoint.
  tailTtl: CacheTtl | null;
  breakpoints: number;
}


export interface CacheUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite5mTokens: number | null;
  cacheWrite1hTokens: number | null;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function breakpointTtl(value: unknown): CacheTtl | null {
  if (!isObject(value)) return null;
  return value.ttl === "1h" ? "1h" : "5m";
}

function blockBreakpoints(blocks: unknown, out: CacheTtl[]): void {
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    const ttl = isObject(block) ? breakpointTtl(block.cache_control) : null;
    if (ttl !== null) out.push(ttl);
  }
}

const BLOCK_LISTS = new Set(["tools", "system", "messages"]);
const MAX_COMPARED_STRING_BYTES = 256;

// Read model and cache_control.ttl without decoding the prompt.
function requestSkeleton(
  body: Uint8Array,
): JsonObject | null {
  const json = new JsonBytes(body);
  const request: JsonObject = {};
  const comparable = (span: Span): unknown =>
    json.isString(span.start) &&
    span.end - span.start <= MAX_COMPARED_STRING_BYTES
      ? json.parse(span)
      : false;
  const reduce = (
    at: number,
    into: JsonObject,
    key: string,
    member: string,
    read: (span: Span) => unknown,
  ) => {
    if (!json.isObject(at)) {
      into[key] = null;
      return undefined;
    }
    const kept: JsonObject = {};
    into[key] = kept;
    return json.eachMember(at, (name, value) => {
      if (name !== member) return undefined;
      const span = json.span(value);
      if (span !== null) kept[member] = read(span);
      return span?.end ?? -1;
    });
  };
  const blocks = (at: number, out: unknown[]) =>
    json.eachElement(at, (block) => {
      if (!json.isObject(block)) {
        out.push(null);
        return undefined;
      }
      const kept: JsonObject = {};
      out.push(kept);
      return json.eachMember(block, (key, value) =>
        key === "cache_control"
          ? reduce(value, kept, key, "ttl", comparable) : undefined,
      );
    });
  const valid = json.eachTopLevelMember((key, value) => {
    if (BLOCK_LISTS.has(key)) {
      if (!json.isArray(value)) {
        request[key] = null;
        return undefined;
      }
      const out: unknown[] = [];
      request[key] = out;
      if (key !== "messages") return blocks(value, out);
      return json.eachElement(value, (message) => {
        if (!json.isObject(message)) {
          out.push(null);
          return undefined;
        }
        const kept: JsonObject = { content: null };
        out.push(kept);
        return json.eachMember(message, (field, at) => {
          if (field !== "content") return undefined;
          const content: unknown[] = [];
          kept.content = json.isArray(at) ? content : null;
          return json.isArray(at) ? blocks(at, content) : undefined;
        });
      });
    }
    if (key === "model") {
      const span = json.span(value);
      if (span !== null)
        request.model = json.isString(value) ? json.parse(span) : null;
      return span?.end ?? -1;
    }
    if (key === "cache_control")
      return reduce(value, request, key, "ttl", comparable);
    return undefined;
  });
  return valid ? request : null;
}

export function describeClaudeRequest(body: Uint8Array): ClaudeRequestShape {
  let skeleton: ReturnType<typeof requestSkeleton>;
  try {
    skeleton = requestSkeleton(body);
  } catch {
    skeleton = null;
  }
  if (skeleton === null)
    return {
      model: null,
      family: "other",
      tailTtl: null,
      breakpoints: 0,
    };
  const request = skeleton;
  const model = typeof request.model === "string" ? request.model : null;
  const ttls: CacheTtl[] = [];
  blockBreakpoints(request.tools, ttls);
  blockBreakpoints(request.system, ttls);
  if (Array.isArray(request.messages)) {
    for (const message of request.messages) {
      if (isObject(message)) blockBreakpoints(message.content, ttls);
    }
  }
  const automatic = breakpointTtl(request.cache_control);
  if (automatic !== null) ttls.push(automatic);
  return {
    model,
    family: modelFamily(model),
    tailTtl: ttls.at(-1) ?? null,
    breakpoints: ttls.length,
  };
}


function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export function cacheUsageFrom(value: unknown): CacheUsage | null {
  if (!isObject(value)) return null;
  const read = count(value.cache_read_input_tokens);
  const write = count(value.cache_creation_input_tokens);
  if (read === null && write === null) return null;
  const split = isObject(value.cache_creation) ? value.cache_creation : null;
  return {
    inputTokens: count(value.input_tokens),
    outputTokens: count(value.output_tokens),
    cacheReadTokens: read ?? 0,
    cacheWriteTokens: write ?? 0,
    cacheWrite5mTokens: split ? count(split.ephemeral_5m_input_tokens) : null,
    cacheWrite1hTokens: split ? count(split.ephemeral_1h_input_tokens) : null,
  };
}

const MAX_SSE_LINE_BYTES = 64 * 1024;
const MAX_JSON_BODY_BYTES = 1024 * 1024;

export interface UsageTap {
  push(chunk: Uint8Array): void;
  usage(): CacheUsage | null;
}

// Reads cache usage from a response body as it streams to the client, without changing it.
// SSE: the cache counts are in `message_start`; `message_delta` updates output tokens. Only lines
// that start with one of those two event payloads are parsed, and an oversized line is skipped.
// JSON: the body is parsed once at the end if it fits in 1 MiB.
export function createUsageTap(contentType: string | null): UsageTap {
  const eventStream =
    contentType?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
  const decoder = new TextDecoder();
  let usage: CacheUsage | null = null;
  if (eventStream) {
    let line = "";
    let skipping = false;
    const readLine = (text: string) => {
      if (!text.startsWith("data:")) return;
      const payload = text.slice(5).trim();
      if (
        !payload.startsWith('{"type":"message_start"') &&
        !payload.startsWith('{"type":"message_delta"')
      )
        return;
      try {
        const event = JSON.parse(payload) as JsonObject;
        if (event.type === "message_start" && isObject(event.message))
          usage = cacheUsageFrom(event.message.usage);
        else if (event.type === "message_delta" && usage !== null) {
          const delta = isObject(event.usage) ? event.usage : null;
          const output = count(delta?.output_tokens);
          if (output !== null) usage = { ...usage, outputTokens: output };
        }
      } catch {}
    };
    return {
      push(chunk) {
        const text = decoder.decode(chunk, { stream: true });
        let start = 0;
        for (let index = text.indexOf("\n"); index >= 0; ) {
          if (!skipping) readLine((line + text.slice(start, index)).trimEnd());
          line = "";
          skipping = false;
          start = index + 1;
          index = text.indexOf("\n", start);
        }
        if (skipping) return;
        line += text.slice(start);
        if (line.length > MAX_SSE_LINE_BYTES) {
          line = "";
          skipping = true;
        }
      },
      usage: () => usage,
    };
  }
  return jsonBodyTap((parsed) => cacheUsageFrom(parsed.usage));
}

// A non-streamed body, buffered up to 1 MiB and parsed once at the end.
function jsonBodyTap(read: (body: JsonObject) => CacheUsage | null): UsageTap {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let overflow = false;
  return {
    push(chunk) {
      if (overflow) return;
      bytes += chunk.byteLength;
      if (bytes > MAX_JSON_BODY_BYTES) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    },
    usage() {
      if (overflow || chunks.length === 0) return null;
      const body = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      try {
        const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown;
        return isObject(parsed) ? read(parsed) : null;
      } catch {
        return null;
      }
    },
  };
}

// Codex (OpenAI Responses) usage in the same shape. input_tokens includes cached_tokens, so the
// uncached part becomes inputTokens and cached_tokens cacheReadTokens. The ChatGPT backend also
// reports input_tokens_details.cache_write_tokens (0 so far), billed as uncached input: it stays in
// inputTokens, and cacheWriteTokens is 0 with its TTL split unknown. output_tokens includes
// reasoning tokens.
export function codexUsageFrom(value: unknown): CacheUsage | null {
  if (!isObject(value)) return null;
  const input = count(value.input_tokens);
  const details = isObject(value.input_tokens_details)
    ? value.input_tokens_details
    : null;
  const cached = count(details?.cached_tokens) ?? 0;
  if (input === null) return null;
  return {
    inputTokens: Math.max(0, input - cached),
    outputTokens: count(value.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    cacheWrite5mTokens: null,
    cacheWrite1hTokens: null,
  };
}

// The usage of a Codex response as it streams. The ChatGPT Codex backend streams SSE with no
// content-type header, so the body's first byte decides: a JSON body starts with `{`, parsed once
// at the end if it fits in 1 MiB; anything else is SSE.
export function createCodexUsageTap(): UsageTap {
  let tap: UsageTap | null = null;
  return {
    push(chunk) {
      if (tap === null) {
        const first = chunk.find((byte) => !JSON_WHITESPACE.has(byte));
        if (first === undefined) return;
        tap =
          first === 0x7b
            ? jsonBodyTap((parsed) => codexUsageFrom(parsed.usage))
            : codexEventTap();
      }
      tap.push(chunk);
    },
    usage: () => tap?.usage() ?? null,
  };
}

const JSON_WHITESPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);

// SSE carries the usage in the final response.completed (or response.incomplete) event, whose line
// holds the whole response, so only that line is kept and parsed, up to 4 MiB. Every other line is
// dropped once its first HEAD characters show its type, and none is built or parsed past the cap.
const MAX_CODEX_EVENT_BYTES = 4 * 1024 * 1024;
const HEAD = 48;

function codexEventTap(): UsageTap {
  const decoder = new TextDecoder();
  let usage: CacheUsage | null = null;
  let line = "";
  let keeping: boolean | null = null;
  const readLine = (text: string) => {
    try {
      const event = JSON.parse(text.slice(5).trim()) as JsonObject;
      if (isObject(event.response))
        usage = codexUsageFrom(event.response.usage) ?? usage;
    } catch {}
  };
  return {
    push(chunk) {
      const text = decoder.decode(chunk, { stream: true });
      let start = 0;
      for (let index = text.indexOf("\n"); index >= 0; ) {
        keeping ??= isFinalCodexEvent(line + text.slice(start, Math.min(index, start + HEAD)));
        if (keeping && line.length + index - start <= MAX_CODEX_EVENT_BYTES)
          readLine((line + text.slice(start, index)).trimEnd());
        line = "";
        keeping = null;
        start = index + 1;
        index = text.indexOf("\n", start);
      }
      if (keeping === false) return;
      if (line.length + text.length - start > MAX_CODEX_EVENT_BYTES) {
        line = "";
        keeping = false;
        return;
      }
      line += text.slice(start);
      if (keeping === null && line.length >= HEAD) {
        keeping = isFinalCodexEvent(line);
        if (!keeping) line = "";
      }
    },
    usage: () => usage,
  };
}

function isFinalCodexEvent(line: string): boolean {
  return /^data:\s*\{"type":"response\.(completed|incomplete|failed)"/u.test(
    line,
  );
}

