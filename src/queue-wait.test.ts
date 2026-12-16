import { describe, expect, it } from "vitest"
import { detectQueueWait } from "./upstream-error.js"
import { peekSseQueueWait } from "./queue-wait.js"

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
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

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

const queueMessage =
  "The model is currently under high demand. You are now in position 91 of the queue. Thank you for your patience."

describe("detectQueueWait", () => {
  it("extracts the position from English and Chinese queue notices", () => {
    expect(detectQueueWait(queueMessage)).toEqual({ position: 91 })
    expect(detectQueueWait({ error: { message: queueMessage } })).toEqual({ position: 91 })
    expect(detectQueueWait("当前排队中，第 12 位，请耐心等待")).toEqual({ position: 12 })
    expect(detectQueueWait("当前排队中，请稍后重试")).toEqual({})
  })

  it("does not treat queue-full or unrelated errors as queue waiting", () => {
    expect(detectQueueWait("Queue capacity exceeded (Current length: 100+)")).toBeNull()
    expect(detectQueueWait({ error: { message: "Invalid request" } })).toBeNull()
  })
})

describe("peekSseQueueWait", () => {
  it("detects a queue event split across network chunks", async () => {
    const event = `event: error\ndata: ${JSON.stringify({ error: { message: queueMessage } })}\n\n`
    const mid = Math.floor(event.length / 2)
    const result = await peekSseQueueWait(streamOf([event.slice(0, mid), event.slice(mid)]))
    expect(result).toEqual({ kind: "queue", info: { position: 91 } })
  })

  it("replays non-queue events byte-for-byte", async () => {
    const payload = `id: 0\ndata: ${JSON.stringify({
      id: "c1",
      choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
    })}\n\n`
    const result = await peekSseQueueWait(streamOf([payload.slice(0, 15), payload.slice(15)]))
    expect(result.kind).toBe("stream")
    if (result.kind === "stream") expect(await readStream(result.stream)).toBe(payload)
  })

  it("ignores comments before the first real event", async () => {
    const payload = `: keep-alive\n\ndata: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
    })}\n\n`
    const result = await peekSseQueueWait(streamOf([payload]))
    expect(result.kind).toBe("stream")
    if (result.kind === "stream") expect(await readStream(result.stream)).toBe(payload)
  })
})
