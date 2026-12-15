// Dynamic model list fetch + fallback.
//
// Ported from deveco-code packages/opencode/src/plugin/deveco-models.ts,
// replacing effect Schema with hand-written type guards (no effect runtime dep).
// Behaviour is otherwise equivalent: GET modelConfig with the access token,
// map to opencode's ModelInfo shape, apply blacklist, fall back to defaults
// on any failure.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEVECO_DEFAULTS,
  DEVECO_MODEL_CONFIG_URL,
  PLUGIN_VERSION,
  STATIC_PROVIDER_FIELDS,
  type ModelInfo,
  type ProviderInfo,
  log,
} from "./config.js"
import { envFetch } from "./env-fetch.js"

// ---------------------------------------------------------------------------
// Raw API shapes (subset of the fields we actually consume)
// ---------------------------------------------------------------------------

interface RawModelConfig {
  id?: number
  model_id?: string
  thinking_mode?: string
  input_modalities?: string[]
  context_window?: number
  output?: string | number
  tool_choice?: string
  tool_call_mode?: string
  /** JSON text declaring the effort tiers this model accepts (see parseReasoningEfforts). */
  reasoning_effort?: unknown
}

/** Parsed cloud `reasoning_effort` payload: the accepted tiers plus the tier to
 * use when a request names none. The cloud ships JSON text; both the current
 * `{level:[...],default:"..."}` form and the rollout-era plain array are
 * accepted, and a default outside the level list is ignored — the same
 * tolerance as the upstream plugin (deveco-models.ts parseReasoningEfforts). */
export interface ReasoningEfforts {
  levels: string[]
  default?: string
}

function stringItems(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : []
}

export function parseReasoningEfforts(raw: unknown): ReasoningEfforts {
  if (typeof raw !== "string") return { levels: [] }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return { levels: stringItems(parsed) }
    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as { level?: unknown; default?: unknown }
      const levels = stringItems(obj.level)
      const def =
        typeof obj.default === "string" && levels.includes(obj.default) ? obj.default : undefined
      return { levels, default: def }
    }
    return { levels: [] }
  } catch {
    return { levels: [] }
  }
}

interface RawInnerModel {
  protocol?: string
  group_name?: string
  model_configs?: RawModelConfig[]
  task_default_model_map?: Record<string, string>
}

interface RawApiResponse {
  code?: number
  body?: {
    version?: number
    inner_models?: RawInnerModel[]
  }
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

function parseOutputLimit(output: string | number | undefined): number | undefined {
  if (output == null) return undefined
  if (typeof output === "number") return output
  const num = parseInt(output, 10)
  return isNaN(num) ? undefined : num
}

/** Fallbacks the upstream plugin applies when the cloud omits a size: leaving
 * them unset makes opencode treat the model as 0-context. */
const DEFAULT_CONTEXT_LIMIT = 32768
const DEFAULT_OUTPUT_LIMIT = 8192

/** Modality names opencode's schema accepts; the cloud may send others. */
const KNOWN_MODALITIES = ["text", "audio", "image", "video", "pdf"]

function toInputModalities(modalities: string[] | undefined): string[] {
  const known = (modalities ?? []).filter((m) => KNOWN_MODALITIES.includes(m))
  return known.length > 0 ? known : ["text"]
}

function mapModelConfigToInternal(config: RawModelConfig): ModelInfo {
  const info: ModelInfo = {
    name: config.model_id,
    limit: {
      context: config.context_window || DEFAULT_CONTEXT_LIMIT,
      output: parseOutputLimit(config.output) ?? DEFAULT_OUTPUT_LIMIT,
    },
    modalities: { input: toInputModalities(config.input_modalities), output: ["text"] },
  }
  if (config.thinking_mode === "on") info.reasoning = true
  if (config.tool_call_mode === "tool_calls") info.tool_call = true

  // The cloud declares which effort tiers the model understands and which one
  // to use by default. Exposing the tiers as variants lets the client switch
  // them; the default rides options into every request until it does. Only
  // reasoning models get either — same gate as the upstream plugin.
  const efforts = parseReasoningEfforts(config.reasoning_effort)
  if (info.reasoning && efforts.levels.length > 0) {
    info.variants = Object.fromEntries(
      efforts.levels.map((effort) => [effort, { reasoningEffort: effort }]),
    )
  }
  if (info.reasoning && efforts.default) {
    info.options = { reasoningEffort: efforts.default }
  }
  return info
}

function filterBlacklist(models: Record<string, ModelInfo>, blacklist: string[]): ProviderInfo {
  const filteredModels = Object.fromEntries(
    Object.entries(models).filter(([id]) => !blacklist.includes(id)),
  )
  return { ...STATIC_PROVIDER_FIELDS, models: filteredModels }
}

// ---------------------------------------------------------------------------
// API fetch
// ---------------------------------------------------------------------------

function modelConfigUrl(): string {
  return `${DEVECO_MODEL_CONFIG_URL}?localVersion=0&pluginVersion=CLI.${PLUGIN_VERSION}`
}

interface FetchedModels {
  models: Record<string, ModelInfo>
  taskDefaultModelMap?: Record<string, string>
}

async function fetchModelsFromAPI(accessToken: string): Promise<FetchedModels> {
  const response = await envFetch(modelConfigUrl(), {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(5000),
  })

  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(`Model config API returned ${response.status}: ${body}`)
  }

  const raw = (await response.json()) as RawApiResponse
  if (raw.code !== 200) {
    throw new Error(`Model config API returned code ${raw.code}`)
  }

  // extract task_default_model_map directly from raw (not modelled above)
  let taskDefaultModelMap: Record<string, string> | undefined
  const innerModels = raw.body?.inner_models
  if (Array.isArray(innerModels)) {
    for (const group of innerModels) {
      if (group?.task_default_model_map && typeof group.task_default_model_map === "object") {
        taskDefaultModelMap = group.task_default_model_map
      }
    }
  }

  const models: Record<string, ModelInfo> = {}
  for (const group of innerModels ?? []) {
    for (const config of group.model_configs ?? []) {
      if (typeof config.model_id === "string" && config.model_id) {
        models[config.model_id] = mapModelConfigToInternal(config)
      }
    }
  }

  log.debug("fetched models config", { count: Object.keys(models).length })
  return { models, taskDefaultModelMap }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

let cachedConfig: ProviderInfo | null = null
let cachedConfigAt = 0
let cachedTaskDefaultModelMap: Record<string, string> | null = null
let refreshInFlight: Promise<void> | null = null
let lastRefreshFailedAt = 0
let refreshGeneration = 0

/** Cache TTL in ms — after this, the next request re-fetches from the API. */
const CACHE_TTL_MS = 60 * 60 * 1000 // 1 hour

/** A failed refresh keeps the last known catalog and waits before retrying. */
const REFRESH_RETRY_COOLDOWN_MS = 30 * 1000

/**
 * Returns the DevEco provider config. Tries the dynamic API first (cached on
 * success), and keeps the last known catalog when a refresh fails. Falls back
 * to the static defaults only when nothing has ever been fetched.
 */
export async function getDevecoProviderConfig(accessToken: string): Promise<ProviderInfo> {
  if (cachedConfig && Date.now() - cachedConfigAt < CACHE_TTL_MS) return cachedConfig

  // Keep this semantic intentionally: upstream puts the vision-only model
  // (tool_call: none) into task_default_model_map.blacklist, so
  // the public list keeps the text models that support the full agent/tool
  // loop. The hidden VL model is still used internally as the image fallback
  // (src/vision-routing.ts), so no blacklist change is needed.
  const defaultBlacklist =
    DEVECO_DEFAULTS.taskDefaultModelMap.blacklist?.split(",") ?? []
  const fallback = () => filterBlacklist({ ...DEVECO_DEFAULTS.provider.models }, defaultBlacklist)

  // A concurrent refresh already owns the network call; share its result.
  if (refreshInFlight) {
    await refreshInFlight
    return cachedConfig ?? fallback()
  }

  // Do not hammer the gateway after a failure; keep serving the last catalog.
  if (lastRefreshFailedAt && Date.now() - lastRefreshFailedAt < REFRESH_RETRY_COOLDOWN_MS) {
    return cachedConfig ?? fallback()
  }

  const generation = refreshGeneration
  let task: Promise<void> = Promise.resolve()
  task = (async () => {
    try {
      const { models, taskDefaultModelMap } = await fetchModelsFromAPI(accessToken)
      if (!models || Object.keys(models).length === 0) {
        throw new Error("model config returned no models")
      }
      if (generation !== refreshGeneration) return
      cachedConfig = filterBlacklist(
        models,
        taskDefaultModelMap?.blacklist?.split(",") ?? [],
      )
      cachedConfigAt = Date.now()
      cachedTaskDefaultModelMap = taskDefaultModelMap ?? DEVECO_DEFAULTS.taskDefaultModelMap
      lastRefreshFailedAt = 0
      persistModels(cachedConfig, cachedTaskDefaultModelMap)
    } catch (err) {
      if (generation !== refreshGeneration) return
      lastRefreshFailedAt = Date.now()
      log.warn(
        cachedConfig
          ? "failed to refresh models, keeping the last known catalog"
          : "failed to fetch models, using defaults",
        { error: String(err) },
      )
    } finally {
      if (refreshInFlight === task) refreshInFlight = null
    }
  })()
  refreshInFlight = task
  await task
  return cachedConfig ?? fallback()
}

/** Returns the cached task→model map (defaults until dynamic config is fetched). */
export function getTaskDefaultModelMap(): Record<string, string> {
  return cachedTaskDefaultModelMap ?? DEVECO_DEFAULTS.taskDefaultModelMap
}

/**
 * Model ids the upstream declares as text-input-only, derived from the cached
 * model config — `input_modalities` is the authoritative answer, so a model the
 * upstream adds (or whose modalities change) is classified correctly without a
 * code change.
 *
 * Returns null when no config is cached (cold start, offline, not logged in),
 * which tells the caller to fall back to its static list. A cached config wins
 * even when it yields an empty set: "no text-only models" is then the
 * upstream's own statement, not a gap to fill in.
 */
/**
 * The effort tiers the cloud declared for a model, or null when it declared
 * none (or nothing is cached). A client speaking the wider OpenAI vocabulary
 * can name a tier the model never advertised; callers snap such a request onto
 * a tier the upstream actually understands.
 */
export function reasoningLevelsFromConfig(modelId: string): string[] | null {
  const variants = cachedConfig?.models?.[modelId]?.variants
  if (!variants) return null
  const levels = Object.keys(variants)
  return levels.length > 0 ? levels : null
}

export function textOnlyModelsFromConfig(): Set<string> | null {
  const models = cachedConfig?.models
  if (!models) return null
  const ids = new Set<string>()
  for (const [id, info] of Object.entries(models)) {
    const input = info.modalities?.input
    if (Array.isArray(input) && input.length > 0 && !input.includes("image")) {
      ids.add(id)
    }
  }
  return ids
}

// ---------------------------------------------------------------------------
// Persisted catalog
//
// opencode's config hook is synchronous and runs before any network call can
// happen, so the cloud catalog — including the effort tiers each model
// declares — has to be on disk for the hook to inject it. The file sits next
// to the jwtToken and is rewritten whenever a fetch succeeds.
// ---------------------------------------------------------------------------

function modelsCachePath(): string {
  const base =
    process.env.OPENCODE_CONFIG_DIR ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode")
  return path.join(base, "opencode-deveco", "models.json")
}

export interface PersistedModels {
  config: ProviderInfo
  taskMap?: Record<string, string>
}

/** Persist the fetched catalog so the next start can inject it without waiting
 * for a network round-trip. Best effort: a failure only costs a cold start on
 * the static defaults. */
export function persistModels(config: ProviderInfo, taskMap?: Record<string, string>): void {
  const file = modelsCachePath()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: Date.now(), config, taskMap }), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (err) {
    log.warn("failed to persist the model catalog", { error: String(err) })
  }
}

/** Read the persisted catalog, or null when there is none / it is unreadable. */
export function loadPersistedModels(): PersistedModels | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(modelsCachePath(), "utf8")) as {
      config?: ProviderInfo
      taskMap?: Record<string, string>
    }
    if (!parsed || typeof parsed !== "object") return null
    if (!parsed.config || typeof parsed.config !== "object") return null
    return { config: parsed.config, taskMap: parsed.taskMap }
  } catch {
    return null
  }
}

/** Reset caches (used when the user re-logs in). */
export function resetModelCache(): void {
  refreshGeneration += 1
  cachedConfig = null
  cachedConfigAt = 0
  cachedTaskDefaultModelMap = null
  refreshInFlight = null
  lastRefreshFailedAt = 0
}
