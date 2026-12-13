// Turn the upstream's over-limit rejection into a message the caller can act
// on. DevEco's explicit length errors name the limit in different shapes
// (deepseek: "OverLimitRequestBody" / "maximum input length"; other gateways:
// "prompt length" or "context length"), so the check stays pattern-based.
//
// GLM models sometimes report a 403 ModelServiceError instead. That response is
// indistinguishable from a genuine backend overload, so it is deliberately not
// rewritten here.

import { DEVECO_MODEL_LIMITS, exposedModelId } from "./config.js"

const OVER_LIMIT_PATTERNS = [
  /OverLimitRequestBody/i,
  /prompt length/i,
  /maximum input length/i,
  /context length/i,
  /too many tokens/i,
]

export function describeUpstreamLimitError(
  status: number,
  bodyText: string,
  model?: string,
): string | null {
  if (status !== 400 && status !== 413) return null
  if (!OVER_LIMIT_PATTERNS.some((pattern) => pattern.test(bodyText))) return null
  const label = model ? exposedModelId(model) : "this model"
  const limit = model ? DEVECO_MODEL_LIMITS[model] : undefined
  const detail = limit
    ? `This channel allows ${limit.context.toLocaleString("en-US")} context tokens for ${label}; reduce the prompt and retry.`
    : `The prompt exceeds the channel's context limit for ${label}; reduce the prompt and retry.`
  return `DevEco rejected the prompt as too long. ${detail}`
}

/** Append the hint to the upstream error message, preserving the rest of the
 * payload (OpenAI and Anthropic error bodies both carry `error.message`). */
export function appendLimitHint(bodyText: string, hint: string): string {
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>
      const error = record.error
      if (error && typeof error === "object") {
        const nested = error as Record<string, unknown>
        if (typeof nested.message === "string") {
          nested.message = `${nested.message}\n\n${hint}`
          return JSON.stringify(record)
        }
      }
      if (typeof record.message === "string") {
        record.message = `${record.message}\n\n${hint}`
        return JSON.stringify(record)
      }
    }
  } catch {
    /* fall through to a fresh error object */
  }
  return JSON.stringify({
    error: {
      message: `${bodyText.slice(0, 500)}\n\n${hint}`,
      type: "invalid_request_error",
    },
  })
}
