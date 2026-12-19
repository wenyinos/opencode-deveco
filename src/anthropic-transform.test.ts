import { describe, it, expect } from "vitest"
import {
  anthropicToOpenaiChat,
  openaiChatToAnthropic,
  openaiChatStreamToAnthropic,
  type AnthropicRequest,
} from "./anthropic-transform.js"

/** Collect a transformed SSE stream into one string. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out
}

describe("anthropicToOpenaiChat", () => {
  const baseReq: AnthropicRequest = {
    model: "claude-sonnet-4-20250514",
    max_tokens: 1024,
    messages: [{ role: "user", content: "hello" }],
  }

  it("converts basic text request", () => {
    const result = anthropicToOpenaiChat(baseReq)
    expect(result.model).toBe("claude-sonnet-4-20250514")
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toEqual({ role: "user", content: "hello" })
    expect(result.stream).toBe(false)
  })

  it("converts system prompt", () => {
    const req = { ...baseReq, system: "You are a helpful assistant." }
    const result = anthropicToOpenaiChat(req)
    expect(result.messages).toHaveLength(2)
    expect(result.messages[0]).toEqual({ role: "system", content: "You are a helpful assistant." })
  })

  it("converts array system prompt", () => {
    const req = { ...baseReq, system: [{ type: "text" as const, text: "Line 1" }, { type: "text" as const, text: "Line 2" }] }
    const result = anthropicToOpenaiChat(req)
    expect(result.messages[0]).toEqual({ role: "system", content: "Line 1\nLine 2" })
  })

  it("sets stream_options when streaming", () => {
    const req = { ...baseReq, stream: true }
    const result = anthropicToOpenaiChat(req)
    expect(result.stream).toBe(true)
    expect(result.stream_options).toEqual({ include_usage: true })
  })

  it("converts tools", () => {
    const req = {
      ...baseReq,
      tools: [{
        name: "bash",
        description: "Run a command",
        input_schema: { type: "object", properties: { cmd: { type: "string" } } },
      }],
    }
    const result = anthropicToOpenaiChat(req)
    expect(result.tools).toHaveLength(1)
    expect(result.tools![0].function.name).toBe("bash")
    expect(result.tools![0].function.parameters).toEqual(req.tools[0].input_schema)
  })

  it("filters BatchTool", () => {
    const req = {
      ...baseReq,
      tools: [
        { name: "BatchTool", description: "batch", input_schema: {} },
        { name: "bash", description: "run", input_schema: {} },
      ],
    }
    const result = anthropicToOpenaiChat(req)
    expect(result.tools).toHaveLength(1)
    expect(result.tools![0].function.name).toBe("bash")
  })

  it("converts tool_choice", () => {
    expect(anthropicToOpenaiChat({ ...baseReq, tool_choice: { type: "auto" } }).tool_choice).toBe("auto")
    expect(anthropicToOpenaiChat({
      ...baseReq,
      tool_choice: { type: "any" },
      tools: [{ name: "bash", input_schema: {} }],
    }).tool_choice).toBe("required")
    expect(anthropicToOpenaiChat({ ...baseReq, tool_choice: { type: "none" } }).tool_choice).toBe("none")
  })

  it("emulates a forced tool without the object form DevEco rejects", () => {
    // DevEco types tool_choice as an enum, so {type:"function",...} fails the
    // whole request with a ToolChoiceMode deserialisation error. Requiring a
    // call while offering only the named tool is the same thing to the model.
    const result = anthropicToOpenaiChat({
      ...baseReq,
      tool_choice: { type: "tool", name: "bash" },
      tools: [
        { name: "bash", description: "run", input_schema: {} },
        { name: "read", description: "read", input_schema: {} },
      ],
    })
    expect(result.tool_choice).toBe("required")
    expect(result.tools).toHaveLength(1)
    expect(result.tools![0].function.name).toBe("bash")
  })

  it("drops required tool_choice when the forced tool is not declared", () => {
    const result = anthropicToOpenaiChat({
      ...baseReq,
      tool_choice: { type: "tool", name: "missing" },
      tools: [
        { name: "bash", description: "run", input_schema: {} },
        { name: "read", description: "read", input_schema: {} },
      ],
    })
    expect(result.tools).toHaveLength(0)
    expect(result.tool_choice).toBeUndefined()
  })

  it("forwards max_tokens", () => {
    expect(anthropicToOpenaiChat({ ...baseReq, max_tokens: 64 }).max_tokens).toBe(64)
  })

  it("converts thinking to reasoning_effort", () => {
    expect(anthropicToOpenaiChat({ ...baseReq, thinking: { type: "enabled", budget_tokens: 500 } }).reasoning_effort).toBe("low")
    expect(anthropicToOpenaiChat({ ...baseReq, thinking: { type: "enabled", budget_tokens: 5000 } }).reasoning_effort).toBe("medium")
    expect(anthropicToOpenaiChat({ ...baseReq, thinking: { type: "enabled", budget_tokens: 20000 } }).reasoning_effort).toBe("high")
    expect(anthropicToOpenaiChat({ ...baseReq, thinking: { type: "enabled" } }).reasoning_effort).toBe("high")
  })

  it("converts assistant tool_use blocks to tool_calls", () => {
    const req: AnthropicRequest = {
      ...baseReq,
      messages: [
        { role: "user", content: "list files" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "I'll run ls" },
            { type: "tool_use", id: "tc_1", name: "bash", input: { cmd: "ls" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tc_1", content: "file1.txt\nfile2.txt" },
          ],
        },
      ],
    }
    const result = anthropicToOpenaiChat(req)
    // system: none, assistant msg, tool msg, user msg
    const assistantMsg = result.messages.find((m) => m.role === "assistant")!
    expect(assistantMsg.content).toBe("I'll run ls")
    expect(assistantMsg.tool_calls).toHaveLength(1)
    expect(assistantMsg.tool_calls![0].id).toBe("tc_1")

    const toolMsg = result.messages.find((m) => m.role === "tool")!
    expect(toolMsg.tool_call_id).toBe("tc_1")
    expect(toolMsg.content).toBe("file1.txt\nfile2.txt")
  })

  it("preserves images inside tool_result content", () => {
    const req: AnthropicRequest = {
      ...baseReq,
      messages: [
        { role: "user", content: "看截图" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tc_img", name: "screenshot", input: {} }],
        },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "tc_img",
            content: [
              { type: "text", text: "截图内容：" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
            ],
          }],
        },
      ],
    }
    const result = anthropicToOpenaiChat(req)
    const toolMsg = result.messages.find((m) => m.role === "tool")!
    expect(Array.isArray(toolMsg.content)).toBe(true)
    const content = toolMsg.content as Array<{ type: string; image_url?: { url: string }; text?: string }>
    expect(content).toContainEqual({ type: "text", text: "截图内容：" })
    expect(content).toContainEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,QUJD" },
    })
  })
})

describe("openaiChatToAnthropic", () => {
  it("converts basic text response", () => {
    const response = {
      id: "chatcmpl-123",
      model: "DeepSeek-V4.1-Flash-1017",
      choices: [{
        message: { role: "assistant", content: "Hello!" },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }
    const result = openaiChatToAnthropic(response, "DeepSeek-V4.1-Flash-1017")
    expect(result.type).toBe("message")
    expect(result.role).toBe("assistant")
    expect(result.content).toEqual([{ type: "text", text: "Hello!" }])
    expect(result.stop_reason).toBe("end_turn")
    expect(result.usage.input_tokens).toBe(10)
    expect(result.usage.output_tokens).toBe(5)
  })

  it("converts reasoning content", () => {
    const response = {
      id: "chatcmpl-123",
      model: "DeepSeek-V4.1-Flash-1017",
      choices: [{
        message: { role: "assistant", content: "Answer", reasoning: "Let me think..." },
        finish_reason: "stop",
      }],
    }
    const result = openaiChatToAnthropic(response, "DeepSeek-V4.1-Flash-1017")
    expect(result.content).toHaveLength(2)
    expect(result.content[0]).toEqual({ type: "thinking", thinking: "Let me think..." })
    expect(result.content[1]).toEqual({ type: "text", text: "Answer" })
  })

  it("converts tool calls", () => {
    const response = {
      id: "chatcmpl-123",
      model: "DeepSeek-V4.1-Flash-1017",
      choices: [{
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_1",
            type: "function" as const,
            function: { name: "bash", arguments: '{"cmd":"ls"}' },
          }],
        },
        finish_reason: "tool_calls",
      }],
    }
    const result = openaiChatToAnthropic(response, "DeepSeek-V4.1-Flash-1017")
    expect(result.stop_reason).toBe("tool_use")
    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "bash",
      input: { cmd: "ls" },
    })
  })

  it("maps finish reasons correctly", () => {
    const make = (reason: string | null) => openaiChatToAnthropic({
      id: "x", model: "m",
      choices: [{ message: { role: "assistant", content: "x" }, finish_reason: reason }],
    }, "m")

    expect(make("stop").stop_reason).toBe("end_turn")
    expect(make("tool_calls").stop_reason).toBe("tool_use")
    expect(make("length").stop_reason).toBe("max_tokens")
    expect(make(null).stop_reason).toBe("end_turn")
  })

  it("handles empty choices", () => {
    const response = { id: "x", model: "m", choices: [] }
    const result = openaiChatToAnthropic(response, "m")
    expect(result.content).toEqual([{ type: "text", text: "" }])
    expect(result.stop_reason).toBe("end_turn")
  })

  it("subtracts cache tokens from input", () => {
    const response = {
      id: "x", model: "m",
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } },
    }
    const result = openaiChatToAnthropic(response, "m")
    expect(result.usage.input_tokens).toBe(70)
    expect(result.usage.cache_read_input_tokens).toBe(30)
  })
})

describe("openaiChatStreamToAnthropic", () => {
  const chunk = (delta: unknown) =>
    `data: ${JSON.stringify({ id: "c1", model: "m", choices: [{ delta, index: 0 }] })}\n\n`

  /** A stream that emits some chunks and then fails, like an aborted upstream. */
  function dyingStream(fail: Error): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder()
    let sent = false
    return new ReadableStream({
      pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(encoder.encode(chunk({ content: "部分" })))
          return
        }
        controller.error(fail)
      },
    })
  }

  it("reports why a stream died instead of just truncating", async () => {
    const out = await drain(
      openaiChatStreamToAnthropic(dyingStream(new Error("upstream silent for 120000ms")), "m"),
    )
    // The text that did arrive is kept, its block is closed, and the client is
    // told the real reason rather than being left on a dangling stream.
    expect(out).toContain("部分")
    expect(out).toContain("content_block_stop")
    expect(out).toContain("event: error")
    expect(out).toContain("upstream silent for 120000ms")
  })

  it("surfaces DevEco context overflow as an Anthropic invalid_request_error", async () => {
    const encoder = new TextEncoder()
    const overflow = `data: ${JSON.stringify({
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
    })}\n\n`
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(overflow))
        controller.close()
      },
    })
    const out = await drain(openaiChatStreamToAnthropic(body, "m"))
    expect(out).toContain("event: error")
    expect(out).toContain('"type":"invalid_request_error"')
    expect(out).toContain("maximum context length is 202752 tokens")
    expect(out).not.toContain("OverLimitRequestBody")
  })

  it("maps credit and queue stream errors to Anthropic error types", async () => {
    const cases = [
      {
        payload: {
          type: "error",
          error: {
            type: "CreditExhausted",
            code: "insufficient_credit",
            message: "积分已耗尽，请充值后继续使用 (insufficient_credit)",
          },
        },
        type: "invalid_request_error",
        message: "积分已耗尽",
      },
      {
        payload: {
          type: "error",
          error: {
            type: "QueueCapacityExceeded",
            code: "429",
            message: "Queue capacity exceeded (Current length: 100+). Please retry later.",
          },
        },
        type: "rate_limit_error",
        message: "Queue capacity exceeded",
      },
      {
        payload: {
          type: "error",
          error: {
            message:
              "The model is currently under high demand. You are now in position 11 of the queue. Thank you for your patience.",
          },
        },
        type: "rate_limit_error",
        message: "position 11 of the queue",
      },
    ]
    for (const item of cases) {
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(item.payload)}\n\n`))
          controller.close()
        },
      })
      const out = await drain(openaiChatStreamToAnthropic(body, "m"))
      expect(out).toContain("event: error")
      expect(out).toContain(`"type":"${item.type}"`)
      expect(out).toContain(item.message)
    }
  })

  it("pings the idle watchdog on every upstream chunk", async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(chunk({ content: "a" })))
        controller.enqueue(encoder.encode(": keep-alive\n\n"))
        controller.close()
      },
    })
    let pings = 0
    await drain(openaiChatStreamToAnthropic(body, "m", () => pings++))
    // Two raw chunks — including the keep-alive that produces no client event.
    expect(pings).toBe(2)
  })

  it("reports prompt_tokens in message_start when the first chunk carries usage", async () => {
    const encoder = new TextEncoder()
    const first = `data: ${JSON.stringify({
      id: "c1",
      model: "m",
      choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
      usage: { prompt_tokens: 42, completion_tokens: 1 },
    })}\n\n`
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(first))
        controller.close()
      },
    })
    const out = await drain(openaiChatStreamToAnthropic(body, "m"))
    expect(out).toContain('"input_tokens":42')
  })

  it("reports cache_read_input_tokens in message_start when the upstream sends them", async () => {
    const encoder = new TextEncoder()
    const first = `data: ${JSON.stringify({
      id: "c1",
      model: "m",
      choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
      usage: {
        prompt_tokens: 42,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 30 },
      },
    })}\n\n`
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(first))
        controller.close()
      },
    })
    const out = await drain(openaiChatStreamToAnthropic(body, "m"))
    expect(out).toContain('"input_tokens":12')
    expect(out).toContain('"cache_read_input_tokens":30')
  })
})
