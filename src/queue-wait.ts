// DevEco's "high demand" queue notice arrives as an SSE error event and the
// upstream stream closes right after it. A client that forwards or surfaces
// that event fails the turn. Peek at the first real upstream event: if it is a
// queue-wait notice the caller can retry the whole request (like the official
// client's 5s queue polling); otherwise replay the bytes and stream normally.

import { detectQueueWait, type QueueWaitInfo } from "./upstream-error.js"

export type PeekQueueResult =
  | { kind: "queue"; info: QueueWaitInfo }
  | { kind: "stream"; stream: ReadableStream<Uint8Array> }

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function looksLikeErrorPayload(data: string): boolean {
  const parsed = parseJson(data)
  if (parsed === undefined) return true
  if (typeof parsed === "string") return true
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false
  const obj = parsed as Record<string, unknown>
  return "error" in obj && !("choices" in obj)
}

/**
 * Read SSE events until one is queue-wait or a non-queue event arrives.
 * Bytes already read are replayed on the returned stream, so nothing is lost
 * when the response is handed to the normal pipe/transform.
 */
export async function peekSseQueueWait(
  body: ReadableStream<Uint8Array>,
  onChunk?: () => void,
): Promise<PeekQueueResult> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const raw: Uint8Array[] = []
  let pending = ""
  let eventName = ""
  const dataLines: string[] = []
  let done = false

  const replay = (): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (const chunk of raw) controller.enqueue(chunk)
          while (!done) {
            const next = await reader.read()
            onChunk?.()
            if (next.done) {
              done = true
              break
            }
            controller.enqueue(next.value)
          }
          controller.close()
        } catch (err) {
          controller.error(err)
        }
      },
      cancel() {
        reader.cancel().catch(() => {})
      },
    })

  const finishEvent = (): PeekQueueResult | null => {
    if (!eventName && dataLines.length === 0) return null
    const data = dataLines.join("\n")
    const isError =
      eventName.toLowerCase() === "error" ||
      (dataLines.length > 0 && looksLikeErrorPayload(data))
    if (isError) {
      const info = detectQueueWait(data)
      if (info) return { kind: "queue", info }
    }
    // A real event is available. Replay everything read so far and switch to
    // normal streaming; later queue notices are handled as mid-stream errors.
    return { kind: "stream", stream: replay() }
  }

  const processLine = (line: string): PeekQueueResult | null => {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line
    if (clean === "") return finishEvent()
    if (clean.startsWith(":")) return null
    if (clean.startsWith("event:")) {
      eventName = clean.slice(6).trim()
      return null
    }
    if (clean.startsWith("data:")) {
      dataLines.push(clean.slice(5).trimStart())
      return null
    }
    return null
  }

  const handle = async (result: PeekQueueResult | null): Promise<PeekQueueResult | null> => {
    if (result?.kind === "queue") {
      await reader.cancel().catch(() => {})
      return result
    }
    return result
  }

  try {
    while (!done) {
      const next = await reader.read()
      onChunk?.()
      if (next.done) {
        done = true
        break
      }
      raw.push(next.value)
      pending += decoder.decode(next.value, { stream: true })
      let index = pending.indexOf("\n")
      while (index >= 0) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const result = await handle(processLine(line))
        if (result) return result
        index = pending.indexOf("\n")
      }
    }
    if (pending) {
      const result = await handle(processLine(pending))
      if (result) return result
    }
    const final = await handle(finishEvent())
    if (final) return final
    return { kind: "stream", stream: replay() }
  } catch (err) {
    await reader.cancel().catch(() => {})
    throw err
  }
}
