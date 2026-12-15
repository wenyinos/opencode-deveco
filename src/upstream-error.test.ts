import { describe, expect, it } from "vitest"
import {
  classifyUpstreamError,
  normalizeUpstreamErrorPayload,
  rewriteUpstreamErrorBody,
  rewriteUpstreamErrorSseLine,
} from "./upstream-error.js"

const credit = {
  type: "error",
  error: {
    type: "CreditExhausted",
    code: "insufficient_credit",
    message: "积分已耗尽，请充值后继续使用 (insufficient_credit)",
  },
}

const invalidModel = {
  error: {
    message:
      "The current model request failed or has been retired. Please update or restart the application and switch to another model to retry.",
    type: "InvalidModel",
    code: "403",
  },
}

const queueFull = {
  error: {
    message: "Queue capacity exceeded (Current length: 100+). Please retry later.",
    type: "QueueCapacityExceeded",
    code: "429",
  },
}

describe("upstream error classification", () => {
  it("folds both credit aliases onto insufficient_credit", () => {
    expect(classifyUpstreamError(credit)).toMatchObject({
      kind: "credit",
      type: "invalid_request_error",
      code: "insufficient_credit",
    })
    expect(classifyUpstreamError({ error: { code: "CreditExhausted" } })).toMatchObject({
      kind: "credit",
      code: "insufficient_credit",
    })
    expect(classifyUpstreamError({ type: "error", error: { type: "CreditInsufficient" } })).toMatchObject({
      message: "Cloud credits exhausted; top up and retry.",
    })
  })

  it("recognizes the live InvalidModel body", () => {
    expect(classifyUpstreamError(invalidModel)).toMatchObject({
      kind: "model",
      type: "invalid_request_error",
      code: "model_not_found",
      message: invalidModel.error.message,
    })
  })

  it("recognizes the live QueueCapacityExceeded body and SSE shape", () => {
    expect(classifyUpstreamError(queueFull)).toMatchObject({
      kind: "queue",
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
    })
    expect(classifyUpstreamError(JSON.stringify(queueFull))).toMatchObject({ kind: "queue" })
  })

  it("leaves unrelated errors alone", () => {
    expect(classifyUpstreamError({ error: { type: "BadRequest", code: "400", message: "bad" } })).toBeNull()
    expect(normalizeUpstreamErrorPayload({ error: { type: "OverLimitRequestBody", code: "400" } })).toBeNull()
  })

  it("rewrites stream and non-stream payloads while keeping their envelope", () => {
    const stream = normalizeUpstreamErrorPayload(queueFull) as {
      error: { type: string; code: string; message: string }
    }
    expect(stream.error.type).toBe("rate_limit_error")
    expect(stream.error.code).toBe("rate_limit_exceeded")

    const sse = rewriteUpstreamErrorSseLine(`data: ${JSON.stringify(credit)}`)
    expect(sse).toContain('"code":"insufficient_credit"')
    expect(sse).not.toContain("CreditExhausted")

    const body = rewriteUpstreamErrorBody(JSON.stringify(invalidModel))
    expect(body).toContain('"code":"model_not_found"')
    expect(body).toContain('"type":"invalid_request_error"')
  })
})
