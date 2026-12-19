import { describe, it, expect, afterEach, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  getDevecoProviderConfig,
  loadPersistedModels,
  parseReasoningEfforts,
  reasoningLevelsFromConfig,
  resetModelCache,
} from "./models.js"

describe("parseReasoningEfforts", () => {
  it("reads the current {level,default} payload and the rollout-era array", () => {
    expect(parseReasoningEfforts('{"level":["low","high","max"],"default":"high"}')).toEqual({
      levels: ["low", "high", "max"],
      default: "high",
    })
    expect(parseReasoningEfforts('["low","high"]')).toEqual({ levels: ["low", "high"] })
  })

  it("ignores a default outside the level list and malformed payloads", () => {
    expect(parseReasoningEfforts('{"level":["low"],"default":"max"}')).toEqual({ levels: ["low"] })
    expect(parseReasoningEfforts("not json")).toEqual({ levels: [] })
    expect(parseReasoningEfforts(undefined)).toEqual({ levels: [] })
    expect(parseReasoningEfforts('{"level":["", 7, "low"]}')).toEqual({ levels: ["low"] })
  })
})

describe("model config projection", () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetModelCache()
  })

  it("exposes cloud effort tiers as variants and the default as options", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 200,
          body: {
            inner_models: [
              {
                model_configs: [
                  {
                    model_id: "DeepSeek-V4.1-Flash-1017",
                    thinking_mode: "on",
                    reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
                  },
                  // Declares no efforts: the model must not gain variants.
                  { model_id: "Qwen3_5_397B_A17B_w8a8_single", thinking_mode: "on" },
                ],
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch

    const cfg = await getDevecoProviderConfig("mock-token")
    expect(cfg.models?.["DeepSeek-V4.1-Flash-1017"].variants).toEqual({
      low: { reasoningEffort: "low" },
      high: { reasoningEffort: "high" },
      max: { reasoningEffort: "max" },
    })
    expect(cfg.models?.["DeepSeek-V4.1-Flash-1017"].options).toEqual({ reasoningEffort: "high" })
    expect(cfg.models?.["Qwen3_5_397B_A17B_w8a8_single"].variants).toBeUndefined()
    expect(cfg.models?.["Qwen3_5_397B_A17B_w8a8_single"].options).toBeUndefined()

    expect(reasoningLevelsFromConfig("DeepSeek-V4.1-Flash-1017")).toEqual(["low", "high", "max"])
    expect(reasoningLevelsFromConfig("Qwen3_5_397B_A17B_w8a8_single")).toBeNull()
  })

  it("reports no declared levels when nothing is cached", () => {
    resetModelCache()
    expect(reasoningLevelsFromConfig("DeepSeek-V4.1-Flash-1017")).toBeNull()
  })

  it("fills in the sizes the cloud omits and drops modalities opencode rejects", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 200,
          body: {
            inner_models: [
              { model_configs: [{ model_id: "Tiny", input_modalities: ["text", "hologram"] }] },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch

    const cfg = await getDevecoProviderConfig("mock-token")
    const model = cfg.models?.["Tiny"]
    // opencode treats a missing limit as 0 tokens, so the upstream defaults apply.
    expect(model?.limit).toEqual({ context: 32768, output: 8192 })
    expect(model?.modalities).toEqual({ input: ["text"], output: ["text"] })
  })

  it("persists the fetched catalog for the next start", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-deveco-models-"))
    const oldDir = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = dir
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            code: 200,
            body: { inner_models: [{ model_configs: [{ model_id: "Persisted" }] }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch
      await getDevecoProviderConfig("mock-token")

      resetModelCache()
      const loaded = loadPersistedModels()
      expect(Object.keys(loaded?.config.models ?? {})).toEqual(["Persisted"])
    } finally {
      if (oldDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = oldDir
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("model refresh reliability", () => {
  const originalFetch = globalThis.fetch
  let oldDir: string | undefined
  let dirs: string[] = []

  const tempConfigDir = () => {
    oldDir = process.env.OPENCODE_CONFIG_DIR
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-deveco-refresh-"))
    dirs.push(dir)
    process.env.OPENCODE_CONFIG_DIR = dir
  }

  const ok = (id: string) =>
    new Response(
      JSON.stringify({
        code: 200,
        body: { inner_models: [{ model_configs: [{ model_id: id, context_window: 100, output: 10 }] }] },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetModelCache()
    vi.restoreAllMocks()
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
    dirs = []
    if (oldDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = oldDir
  })

  it("keeps the last known catalog when a refresh fails and backs off", async () => {
    tempConfigDir()
    let now = 1_000_000
    vi.spyOn(Date, "now").mockImplementation(() => now)

    globalThis.fetch = (async () => ok("Known")) as typeof fetch
    const first = await getDevecoProviderConfig("mock-token")
    expect(first.models?.["Known"]).toBeDefined()

    now += 60 * 60 * 1000 + 1
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return new Response("upstream down", { status: 500 })
    }) as typeof fetch

    const second = await getDevecoProviderConfig("mock-token")
    expect(second.models?.["Known"]).toBeDefined()
    expect(second.models?.["DeepSeek-V4.1-Flash-1017"]).toBeUndefined()

    // The failure cooldown prevents hammering the gateway on every request.
    const third = await getDevecoProviderConfig("mock-token")
    expect(third.models?.["Known"]).toBeDefined()
    expect(calls).toBe(1)
  })

  it("falls back to static defaults when no catalog was ever fetched", async () => {
    tempConfigDir()
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as typeof fetch
    const cfg = await getDevecoProviderConfig("mock-token")
    expect(cfg.models?.["DeepSeek-V4.1-Flash-1017"]).toBeDefined()
  })

  it("shares one refresh across concurrent callers", async () => {
    tempConfigDir()
    let calls = 0
    let resolveFetch!: (response: Response) => void
    globalThis.fetch = (() => {
      calls += 1
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })
    }) as typeof fetch

    const first = getDevecoProviderConfig("mock-token")
    const second = getDevecoProviderConfig("mock-token")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toBe(1)
    resolveFetch(ok("Shared"))

    const [a, b] = await Promise.all([first, second])
    expect(a.models?.["Shared"]).toBeDefined()
    expect(b.models?.["Shared"]).toBeDefined()
  })
})
