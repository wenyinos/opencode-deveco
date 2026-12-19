import { describe, expect, it } from "vitest"
import { appendLimitHint, describeUpstreamLimitError } from "./upstream-limit.js"

describe("describeUpstreamLimitError", () => {
  it("recognises explicit length errors only on 400/413", () => {
    const body = JSON.stringify({ error: { message: "the prompt length 1044994 must less than the maximum input length 1044480" } })
    expect(describeUpstreamLimitError(400, body, "DeepSeek-V4.1-Flash-1017")).toContain("1,048,576")
    expect(describeUpstreamLimitError(413, "OverLimitRequestBody", "DeepSeek-V4.1-Flash-1017")).toContain("1,048,576")
    expect(describeUpstreamLimitError(403, body, "DeepSeek-V4.1-Flash-1017")).toBeNull()
    expect(describeUpstreamLimitError(400, "some other validation error", "DeepSeek-V4.1-Flash-1017")).toBeNull()
  })

  it("uses the model's own declared context limit", () => {
    const body = "OverLimitRequestBody"
    expect(describeUpstreamLimitError(400, body, "DeepSeek-V4.1-Flash-1017")).toContain("1,048,576")
    expect(describeUpstreamLimitError(400, body, "DeepSeek-V4.1-Flash-1017")).toContain(
      "DeepSeek-V4.1-Flash-1017",
    )
    expect(describeUpstreamLimitError(400, body)).toContain("this model")
    // A retired/unknown id has no declared cap: the hint still names it.
    expect(describeUpstreamLimitError(400, body, "retired-model")).toContain("retired-model")
  })
})

describe("appendLimitHint", () => {
  it("keeps the upstream payload and appends the hint to its message", () => {
    const body = JSON.stringify({ error: { message: "too long", type: "BadRequest", code: "400" } })
    const out = JSON.parse(appendLimitHint(body, "hint")) as {
      error: { message: string; type: string; code: string }
    }
    expect(out.error.message).toBe("too long\n\nhint")
    expect(out.error.type).toBe("BadRequest")
    expect(out.error.code).toBe("400")
  })

  it("handles a non-JSON body with a fresh error object", () => {
    const out = JSON.parse(appendLimitHint("plain text", "hint")) as {
      error: { message: string; type: string }
    }
    expect(out.error.message).toContain("plain text")
    expect(out.error.message).toContain("hint")
    expect(out.error.type).toBe("invalid_request_error")
  })
})
