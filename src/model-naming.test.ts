import { describe, expect, it } from "vitest"
import {
  defaultProjectId,
  encodeAgentName,
  exposedModelId,
  newUpstreamTaskId,
  normalizeAffinityId,
  normalizeClientLanguage,
  upstreamModelId,
  upstreamSessionId,
} from "./config.js"

describe("model naming", () => {
  it("exposes the Huawei-deployed GLM name and leaves DeepSeek's wire id alone", () => {
    expect(exposedModelId("GLM-5.3")).toBe("GLM-5.3-DevEco")
    expect(upstreamModelId("GLM-5.3-DevEco")).toBe("GLM-5.3")
    expect(exposedModelId("DeepSeek-V4.1-Flash-1017")).toBe("DeepSeek-V4.1-Flash-1017")
    expect(upstreamModelId("DeepSeek-V4.1-Flash-1017")).toBe("DeepSeek-V4.1-Flash-1017")
  })

  it("keeps the retired GLM-5.1 alias working for old configs", () => {
    expect(exposedModelId("GLM-5.1")).toBe("GLM-5.1-DevEco")
    expect(upstreamModelId("GLM-5.1-DevEco")).toBe("GLM-5.1")
  })

  it("is idempotent for unknown models and already-mapped ids", () => {
    expect(exposedModelId("GLM-5.3-DevEco")).toBe("GLM-5.3-DevEco")
    expect(upstreamModelId("GLM-5.3")).toBe("GLM-5.3")
    expect(exposedModelId("mystery-model")).toBe("mystery-model")
  })
})

describe("normalizeAffinityId", () => {
  it("compacts the 36-char UUID ZCode sends", () => {
    expect(normalizeAffinityId("f1ad4a5f-eb2c-4127-8d46-8de65ef8f7ec")).toBe(
      "f1ad4a5feb2c41278d468de65ef8f7ec",
    )
  })

  it("keeps short ids and hashes over-long ones into 32 hex chars", () => {
    expect(normalizeAffinityId("s1")).toBe("s1")
    expect(normalizeAffinityId("x".repeat(40))).toMatch(/^[0-9a-f]{32}$/)
    expect(normalizeAffinityId("   ")).toBe("")
  })
})

describe("official-shaped affinity values", () => {
  it("emits a 40-hex project id and keeps an explicit override", () => {
    expect(defaultProjectId("/tmp/project-a")).toMatch(/^[0-9a-f]{40}$/)
    const old = process.env.DEVECO_PROJECT_ID
    process.env.DEVECO_PROJECT_ID = "custom-project"
    expect(defaultProjectId("/tmp/project-a")).toBe("custom-project")
    if (old === undefined) delete process.env.DEVECO_PROJECT_ID
    else process.env.DEVECO_PROJECT_ID = old
  })

  it("wraps arbitrary session/task ids in the official prefixes", () => {
    expect(upstreamSessionId("219b2066a0d551cd8492764bc659d55f")).toMatch(/^ses_[0-9a-f]{24}$/)
    expect(upstreamSessionId("ses_existing")).toBe("ses_existing")
    expect(newUpstreamTaskId()).toMatch(/^msg_[0-9a-f]{26}$/)
  })

  it("maps client locales to the gateway's cn/en values", () => {
    expect(normalizeClientLanguage("zh-CN")).toBe("cn")
    expect(normalizeClientLanguage("zh-Hans")).toBe("cn")
    expect(normalizeClientLanguage("cn")).toBe("cn")
    expect(normalizeClientLanguage("en-US")).toBe("en")
    expect(normalizeClientLanguage("fr")).toBe("en")
    expect(normalizeClientLanguage(undefined)).toBe("en")
  })

  it("encodes agent names once, even if the client already encoded them", () => {
    expect(encodeAgentName("build")).toBe("build")
    expect(encodeAgentName("code-reviewer")).toBe("code-reviewer")
    expect(encodeAgentName("标题代理")).toBe(encodeURIComponent("标题代理"))
    expect(encodeAgentName(encodeURIComponent("标题代理"))).toBe(encodeURIComponent("标题代理"))
  })
})
