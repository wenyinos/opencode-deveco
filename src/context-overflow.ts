// DevEco reports context overflow in its own dialect: streaming turns end with
// HTTP 200 + an SSE error whose `type` is `OverLimitRequestBody` and whose
// `code` is "400"; non-streaming turns use an HTTP 400 body of the same shape.
// OpenAI-compatible clients only look for `context_length_exceeded` (or a
// handful of English phrases), so without this rewrite the turn surfaces as an
// ordinary error and automatic compaction never runs.
//
// Keep the known gateway codes ahead of the localized text fallback: an
// unrelated error that merely echoes overflow text must stay classified by its
// code.

type JsonObject = Record<string, unknown>

const KNOWN_ERROR_CODES = new Set([
  "context_length_exceeded",
  "insufficient_quota",
  "insufficient_credit",
  "CreditExhausted",
  "usage_not_included",
  "invalid_prompt",
  "server_is_overloaded",
  "server_error",
])

const OVERFLOW_TEXT_PATTERNS = [
  /当前对话达到上下文容量上限/,
  /this conversation has reached its limit[.\s]*try again later or start a new chat/i,
  /maximum context length is \d+ tokens/i,
  /prompt is too long/i,
  /input is too long for requested model/i,
  /exceeds the context window/i,
  /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i,
]

// Clients recognize these phrases as context overflow. When the gateway only
// provides a localized message, append the same fact in a phrase they know.
const CLIENT_COMPACT_PATTERNS = [
  /maximum context length is \d+ tokens/i,
  /prompt is too long/i,
  /exceeds the context window/i,
  /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i,
]

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function errorNode(payload: JsonObject): JsonObject {
  const nested = asObject(payload.error)
  return nested ?? payload
}

function textParts(payload: JsonObject): string[] {
  const error = errorNode(payload)
  const param = asObject(error.param)
  const parts = [error.message, param?.originalMessage, payload.message]
  return parts.filter((part): part is string => typeof part === "string" && part.length > 0)
}

/** True when the payload is DevEco's structured overflow error or one of its
 * localized limit messages. Known gateway codes win over the text fallback. */
export function isContextOverflowPayload(payload: unknown): boolean {
  if (typeof payload === "string") {
    return OVERFLOW_TEXT_PATTERNS.some((pattern) => pattern.test(payload))
  }
  const obj = asObject(payload)
  if (!obj) return false

  const error = errorNode(obj)
  if (error.type === "OverLimitRequestBody") return true
  const code = error.code
  if (typeof code === "string" && KNOWN_ERROR_CODES.has(code)) return false

  const text = textParts(obj).join("\n")
  return OVERFLOW_TEXT_PATTERNS.some((pattern) => pattern.test(text))
}

function overflowMessage(payload: JsonObject): string {
  const text = textParts(payload).join("\n\n")
  if (CLIENT_COMPACT_PATTERNS.some((pattern) => pattern.test(text))) return text
  return text
    ? `${text}\n\nInput exceeds the context window of this model.`
    : "Input exceeds the context window of this model."
}

/** Rewrite the payload into the standard error shape clients understand while
 * preserving the original gateway message. Returns null for other errors. */
export function normalizeContextOverflowPayload(payload: unknown): JsonObject | null {
  if (!isContextOverflowPayload(payload)) return null
  if (typeof payload === "string") {
    return {
      type: "error",
      error: {
        type: "invalid_request_error",
        code: "context_length_exceeded",
        message: overflowMessage({ error: { message: payload } }),
      },
    }
  }

  const obj = asObject(payload)
  if (!obj) return null
  const nested = asObject(obj.error)
  const source = errorNode(obj)
  const rewritten: JsonObject = {
    ...source,
    type: "invalid_request_error",
    code: "context_length_exceeded",
    message: overflowMessage(obj),
  }
  // Streaming payloads carry a top-level `type: "error"` envelope; non-stream
  // bodies only carry `{ error: ... }`. Preserve whichever shape arrived.
  if (nested) return { ...obj, error: rewritten }
  return { type: "error", error: rewritten }
}

/** Rewrite one SSE `data:` line when it carries a DevEco overflow error. */
export function rewriteContextOverflowSseLine(line: string): string {
  const carriageReturn = line.endsWith("\r") ? "\r" : ""
  const body = carriageReturn ? line.slice(0, -1) : line
  const match = /^(\s*data:\s*)(.*)$/.exec(body)
  if (!match || !match[2]) return line

  const parsed = parseJson(match[2])
  if (parsed === undefined) return line
  const normalized = normalizeContextOverflowPayload(parsed)
  if (!normalized) return line
  return `${match[1]}${JSON.stringify(normalized)}${carriageReturn}`
}

/** Rewrite a whole non-stream JSON error body, or return null when it is not a
 * context-overflow response. */
export function rewriteContextOverflowBody(text: string): string | null {
  const parsed = parseJson(text)
  if (parsed === undefined) return null
  const normalized = normalizeContextOverflowPayload(parsed)
  return normalized ? JSON.stringify(normalized) : null
}

/** Message for an Anthropic `error` event, or null when this is not overflow. */
export function contextOverflowMessage(payload: unknown): string | null {
  if (!isContextOverflowPayload(payload)) return null
  const obj = asObject(payload)
  if (!obj) return typeof payload === "string" ? payload : null
  return overflowMessage(obj)
}

/** Message for a non-stream response body, or null when this is not overflow. */
export function contextOverflowMessageFromBody(text: string): string | null {
  const parsed = parseJson(text)
  if (parsed !== undefined) return contextOverflowMessage(parsed)
  return OVERFLOW_TEXT_PATTERNS.some((pattern) => pattern.test(text)) ? text : null
}
