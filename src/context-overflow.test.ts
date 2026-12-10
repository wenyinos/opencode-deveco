import { describe, expect, it } from "vitest"
import {
  contextOverflowMessage,
  contextOverflowMessageFromBody,
  isContextOverflowPayload,
  normalizeContextOverflowPayload,
  rewriteContextOverflowBody,
  rewriteContextOverflowSseLine,
} from "./context-overflow.js"

const structured = {
  type: "error",
  error: {
    type: "OverLimitRequestBody",
    code: "400",
    message: "当前对话达到上下文容量上限，请稍后重试或创建新对话。",
    param: {
      originalMessage:
        "This model's maximum context length is 202752 tokens. However, you requested 1 output tokens and your prompt contains at least 202752 input tokens.",
    },
  },
}

describe("context overflow detection", () => {
  it("recognizes the structured OverLimitRequestBody stream error", () => {
    expect(isContextOverflowPayload(structured)).toBe(true)
    const normalized = normalizeContextOverflowPayload(structured) as {
      type: string
      error: { type: string; code: string; message: string }
    }
    expect(normalized.type).toBe("error")
    expect(normalized.error.type).toBe("invalid_request_error")
    expect(normalized.error.code).toBe("context_length_exceeded")
    expect(normalized.error.message).toContain("当前对话达到上下文容量上限")
    expect(normalized.error.message).toContain("maximum context length is 202752 tokens")
  })

  it("recognizes localized messages when the type is missing", () => {
    const zh = { error: { code: "400", message: "当前对话达到上下文容量上限，请稍后重试或创建新对话。" } }
    const en = {
      error: {
        code: "400",
        message: "This conversation has reached its limit. Try again later or start a new chat.",
      },
    }
    expect(isContextOverflowPayload(zh)).toBe(true)
    expect(isContextOverflowPayload(en)).toBe(true)
    expect((normalizeContextOverflowPayload(zh) as { error: { code: string } }).error.code).toBe(
      "context_length_exceeded",
    )
  })

  it("keeps known gateway codes ahead of the text fallback", () => {
    const echoed = {
      type: "error",
      error: {
        type: "BadRequest",
        code: "invalid_prompt",
        message: "Invalid prompt: 当前对话达到上下文容量上限，请稍后重试或创建新对话。",
      },
    }
    expect(isContextOverflowPayload(echoed)).toBe(false)
    expect(normalizeContextOverflowPayload(echoed)).toBeNull()
  })

  it("leaves unrelated errors alone", () => {
    expect(
      isContextOverflowPayload({
        type: "error",
        error: { type: "BadRequest", code: "400", message: "Request failed." },
      }),
    ).toBe(false)
    expect(contextOverflowMessage({ error: { message: "当前对话排队中，请稍后重试" } })).toBeNull()
  })

  it("adds a client-recognizable phrase when only a localized message survives", () => {
    const message = contextOverflowMessage({ error: { message: "当前对话达到上下文容量上限，请稍后重试或创建新对话。" } })
    expect(message).toContain("Input exceeds the context window of this model.")
  })
})

describe("context overflow rewrites", () => {
  it("rewrites an SSE data line and preserves its envelope", () => {
    const line = `data: ${JSON.stringify(structured)}`
    const out = rewriteContextOverflowSseLine(line)
    expect(out).toContain('"code":"context_length_exceeded"')
    expect(out).toContain('"type":"invalid_request_error"')
    expect(out).not.toContain("OverLimitRequestBody")
    expect(out.startsWith("data: ")).toBe(true)
  })

  it("leaves event lines, comments and unrelated data untouched", () => {
    expect(rewriteContextOverflowSseLine("event: error")).toBe("event: error")
    expect(rewriteContextOverflowSseLine(": keep-alive")).toBe(": keep-alive")
    expect(rewriteContextOverflowSseLine('data: {"choices":[]}')).toBe('data: {"choices":[]}')
  })

  it("rewrites a non-stream JSON body", () => {
    const body = JSON.stringify({ error: structured.error })
    const out = rewriteContextOverflowBody(body)
    expect(out).not.toBeNull()
    expect(out).toContain('"code":"context_length_exceeded"')
    expect(out).toContain('"type":"invalid_request_error"')
  })

  it("reports a message for non-stream response text", () => {
    const message = contextOverflowMessageFromBody(JSON.stringify({ error: structured.error }))
    expect(message).toContain("maximum context length")
  })
})
