// DevEco's gateway errors are not the OpenAI shapes clients know: model
// failures are `InvalidModel`, queue saturation is `QueueCapacityExceeded`,
// and credit exhaustion arrives as `CreditExhausted` or `insufficient_credit`
// (sometimes only in the message). Left alone, clients either show raw JSON or
// treat the error as retryable. Normalize the three classes while preserving
// the gateway's prose.

type JsonObject = Record<string, unknown>

export type UpstreamErrorKind = "credit" | "model" | "queue"

export interface ClassifiedUpstreamError {
  kind: UpstreamErrorKind
  /** Anthropic-compatible error type. */
  type: "invalid_request_error" | "rate_limit_error"
  /** Stable OpenAI-style code. */
  code: "insufficient_credit" | "model_not_found" | "rate_limit_exceeded"
  message: string
}

const CREDIT_TYPES = new Set([
  "CreditInsufficient",
  "CreditAccountNotFound",
  "CreditAccountUnavailable",
  "CreditServiceUnavailable",
])
const CREDIT_CODES = new Set(["insufficient_credit", "CreditExhausted"])
const CREDIT_MARKER =
  /CreditInsufficient|CreditAccountNotFound|CreditAccountUnavailable|CreditServiceUnavailable|insufficient_credit|credits?[_\s-]?exhausted/i

const MODEL_TYPES = new Set(["InvalidModel", "ModelNotFound", "ModelNotFoundError"])
const MODEL_CODES = new Set(["model_not_found", "InvalidModel"])

const QUEUE_TYPES = new Set(["QueueCapacityExceeded", "QueueFull", "QueueExceeded"])
const QUEUE_CODES = new Set(["QueueCapacityExceeded", "queue_full", "rate_limit_exceeded"])

// The "high demand" queue message means the request is waiting for capacity,
// unlike QueueCapacityExceeded (the queue is already full). The official client
// retries the whole request every 5s while this message keeps arriving.
const QUEUE_WAIT_PATTERNS: RegExp[] = [
  /position\s+(\d+)\s+(?:of|in)\s+(?:the\s+)?queue/i,
  /high demand.{0,200}queue/i,
  /第\s*(\d+)\s*位/,
  /排队/,
]

export interface QueueWaitInfo {
  position?: number
}

function queueWaitFromText(text: string): QueueWaitInfo | null {
  for (const pattern of QUEUE_WAIT_PATTERNS) {
    const match = pattern.exec(text)
    if (!match) continue
    const position = match[1] ? Number.parseInt(match[1], 10) : undefined
    return {
      ...(position !== undefined && Number.isFinite(position) ? { position } : {}),
    }
  }
  return null
}

function errorText(payload: unknown): string | undefined {
  if (typeof payload === "string") {
    const parsed = parseJson(payload)
    if (parsed !== undefined) return errorText(parsed) ?? payload
    return payload
  }
  const obj = asObject(payload)
  if (!obj) return undefined
  const error = obj.error
  if (typeof error === "string") return error
  const nested = asObject(error)
  if (typeof nested?.message === "string") return nested.message
  if (typeof obj.message === "string") return obj.message
  return undefined
}

/** True when the payload carries the gateway's "waiting in queue" message. */
export function detectQueueWait(payload: unknown): QueueWaitInfo | null {
  const text = errorText(payload)
  return text ? queueWaitFromText(text) : null
}

const FALLBACK_MESSAGE: Record<UpstreamErrorKind, string> = {
  credit: "Cloud credits exhausted; top up and retry.",
  model: "The requested model is not available; switch to a supported model and retry.",
  queue: "DevEco queue is full; retry shortly.",
}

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
  return asObject(payload.error) ?? payload
}

function token(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value
  if (typeof value === "number") return String(value)
  return undefined
}

/** Only prose reaches the client: raw JSON and stack traces are not messages. */
function humanMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const message = value.trim()
  if (!message || message.startsWith("{") || message.startsWith("[")) return undefined
  if (/\n\s+at\s/.test(message)) return undefined
  return message
}

function classify(error: JsonObject): ClassifiedUpstreamError | null {
  const type = token(error.type)
  const code = token(error.code)
  const rawMessage = humanMessage(error.message)
  const message = rawMessage ?? ""

  if ((type && CREDIT_TYPES.has(type)) || (code && CREDIT_CODES.has(code)) || CREDIT_MARKER.test(message)) {
    return {
      kind: "credit",
      type: "invalid_request_error",
      code: "insufficient_credit",
      message: rawMessage ?? FALLBACK_MESSAGE.credit,
    }
  }
  if ((type && MODEL_TYPES.has(type)) || (code && MODEL_CODES.has(code))) {
    return {
      kind: "model",
      type: "invalid_request_error",
      code: "model_not_found",
      message: rawMessage ?? FALLBACK_MESSAGE.model,
    }
  }
  if (
    (type && QUEUE_TYPES.has(type)) ||
    (code && QUEUE_CODES.has(code)) ||
    /Queue capacity exceeded/i.test(message) ||
    queueWaitFromText(message)
  ) {
    return {
      kind: "queue",
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      message: rawMessage ?? FALLBACK_MESSAGE.queue,
    }
  }
  return null
}

function classifyPlainText(text: string): ClassifiedUpstreamError | null {
  if (CREDIT_MARKER.test(text)) {
    return {
      kind: "credit",
      type: "invalid_request_error",
      code: "insufficient_credit",
      message: humanMessage(text) ?? FALLBACK_MESSAGE.credit,
    }
  }
  if (queueWaitFromText(text) || /Queue capacity exceeded/i.test(text)) {
    return {
      kind: "queue",
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      message: humanMessage(text) ?? FALLBACK_MESSAGE.queue,
    }
  }
  return null
}

/** Classify a parsed gateway body, direct error object, or raw JSON string. */
export function classifyUpstreamError(payload: unknown): ClassifiedUpstreamError | null {
  if (typeof payload === "string") {
    const parsed = parseJson(payload)
    if (parsed === undefined) return classifyPlainText(payload)
    return classifyUpstreamError(parsed)
  }
  const obj = asObject(payload)
  if (!obj) return null
  return classify(errorNode(obj))
}

/** Rewrite a parsed payload into the standard client-facing error shape. */
export function normalizeUpstreamErrorPayload(payload: unknown): JsonObject | null {
  const classified = classifyUpstreamError(payload)
  if (!classified) return null
  if (typeof payload === "string") {
    return {
      type: "error",
      error: {
        type: classified.type,
        code: classified.code,
        message: classified.message,
      },
    }
  }
  const obj = asObject(payload)
  if (!obj) return null
  const nested = asObject(obj.error)
  const rewritten: JsonObject = {
    ...errorNode(obj),
    type: classified.type,
    code: classified.code,
    message: classified.message,
  }
  // Streaming payloads keep a top-level `type: "error"`; non-stream bodies only
  // carry `{ error: ... }`. Preserve whichever envelope arrived.
  return nested ? { ...obj, error: rewritten } : { type: "error", error: rewritten }
}

/** Rewrite one SSE `data:` line carrying a classifiable gateway error. */
export function rewriteUpstreamErrorSseLine(line: string): string {
  const carriageReturn = line.endsWith("\r") ? "\r" : ""
  const body = carriageReturn ? line.slice(0, -1) : line
  const match = /^(\s*data:\s*)(.*)$/.exec(body)
  if (!match || !match[2]) return line

  const parsed = parseJson(match[2])
  if (parsed === undefined) return line
  const normalized = normalizeUpstreamErrorPayload(parsed)
  if (!normalized) return line
  return `${match[1]}${JSON.stringify(normalized)}${carriageReturn}`
}

/** Rewrite a whole non-stream JSON error body, or null if it is unrelated. */
export function rewriteUpstreamErrorBody(text: string): string | null {
  const parsed = parseJson(text)
  if (parsed === undefined) return null
  const normalized = normalizeUpstreamErrorPayload(parsed)
  return normalized ? JSON.stringify(normalized) : null
}

/** Classify a non-stream response body for the Anthropic adapter. */
export function classifyUpstreamErrorFromBody(text: string): ClassifiedUpstreamError | null {
  return classifyUpstreamError(text)
}
