// The opencode-deveco plugin entry (hybrid architecture).
//
// The published opencode binary does NOT load external plugins' auth hooks, so
// this plugin cannot inject the DevEco Bearer token directly. Instead it uses a
// HYBRID approach:
//
//   1. On load, it starts a LOCAL PROXY server (DevEcoProxy) that holds the
//      DevEco credentials and forwards requests to the real DevEco backend.
//   2. The config hook injects a `deveco` provider whose baseURL points at the
//      local proxy. opencode then sends normal OpenAI-style requests to the
//      proxy; the proxy adds auth + applies DevEco URL quirks + forwards.
//
// The `auth` hook (loader + methods) is still returned for forward-compat: on
// opencode versions that DO load external plugin auth, the auth.loader's custom
// fetch takes over (bypassing the proxy). On versions that don't, the proxy is
// the live path.

import type { Hooks, Plugin, PluginInput } from "@opencode-ai/plugin"
import {
  ACCESS_TOKEN_EXPIRES_MS,
  DEVECO_DEFAULTS,
  DEVECO_EXIT_QUEUE_URL,
  OAUTH_DUMMY_KEY,
  PLUGIN_VERSION,
  PROVIDER_ID,
  defaultProjectId,
  encodeAgentName,
  exposedModelId,
  type ModelInfo,
  newUpstreamTaskId,
  normalizeAffinityId,
  normalizeClientLanguage,
  type ProviderInfo,
  log,
  upstreamModelId,
  upstreamSessionId,
} from "./config.js"
import { createLoginService } from "./auth-login.js"
import { JsonTokenStore } from "./token-store.js"
import { getDevecoProviderConfig, loadPersistedModels, resetModelCache } from "./models.js"
import { DevEcoProxy, conversationKey } from "./proxy.js"
import { applyVisionRouting } from "./vision-routing.js"
import { normalizeOpenAIChatBody } from "./openai-normalize.js"
import { envFetch } from "./env-fetch.js"

// Default local proxy port. Kept in sync with README and the standalone CLI.
const PROXY_PORT = Number(process.env.DEVECO_PROXY_PORT) || 17128
const PROXY_HOST = "127.0.0.1"
const PROXY_BASE_URL = `http://${PROXY_HOST}:${PROXY_PORT}/v2`

// Shared singletons (used by the auth-hook fallback path).
const tokenStore = new JsonTokenStore()
const loginService = createLoginService(tokenStore)

// Per-session Chat-Id map for the auth-loader fallback path.
const sessionChatIdMap = new Map<string, string>()

/** Release the upstream queue slot, matching proxy.ts semantics (one retry). */
function exitQueue(
  key: string,
  chatId: string,
  model: string,
  token: string,
  taskId: string,
): void {
  const url = `${DEVECO_EXIT_QUEUE_URL}?modelId=${encodeURIComponent(model)}`
  const attempt = (retriesLeft: number): void => {
    envFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Session-Id": key,
        "Chat-Id": chatId,
        "x-deveco-session": key,
        "x-deveco-task": taskId,
        "User-Agent": `deveco/${PLUGIN_VERSION}`,
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(5_000),
    })
      .then((r) => {
        if (r.ok) log.debug(`exitSessionQueue -> ${r.status}`)
        else if (retriesLeft > 0) {
          log.warn(`exitSessionQueue -> HTTP ${r.status}, retrying`)
          setTimeout(() => attempt(retriesLeft - 1), 500)
        } else log.warn(`exitSessionQueue -> HTTP ${r.status}`)
      })
      .catch((err) => {
        if (retriesLeft > 0) {
          log.warn("exitSessionQueue failed, retrying", { error: String(err) })
          setTimeout(() => attempt(retriesLeft - 1), 500)
        } else log.warn("exitSessionQueue failed", { error: String(err) })
      })
  }
  attempt(1)
}

/** True when the auth loader is still talking to our own local proxy. */
function isProxyUrl(input: RequestInfo | URL): boolean {
  try {
    const u =
      input instanceof URL
        ? input
        : new URL(typeof input === "string" ? input : (input as Request).url)
    return u.hostname === PROXY_HOST || u.hostname === "localhost"
  } catch {
    return false
  }
}

// Proxy lifecycle — started once on plugin load.
let proxyStarted: Promise<DevEcoProxy> | null = null

function startProxy(): Promise<DevEcoProxy> {
  if (!proxyStarted) {
    proxyStarted = (async () => {
      const proxy = new DevEcoProxy({ port: PROXY_PORT, hostname: PROXY_HOST })
      await proxy.start()
      return proxy
    })().catch((err) => {
      proxyStarted = null // allow retry
      log.error("failed to start DevEco proxy", { error: String(err) })
      throw err
    })
  }
  return proxyStarted
}

// ---------------------------------------------------------------------------
// config hook — inject a `deveco` provider that points at our local proxy.
// The model list comes from the catalog snapshot the last successful fetch
// persisted, so cloud-side model changes reach the picker on the next start;
// the static defaults cover a cold start. A user-owned entry keeps its own
// fields and per-model settings.
// ---------------------------------------------------------------------------

/**
 * Merge the cloud catalog with whatever the user configured: the cloud supplies
 * the metadata (context limits, effort tiers, modalities), an explicit user
 * entry still wins field by field.
 */
export function mergeModels(
  catalog: Record<string, ModelInfo>,
  userModels: unknown,
): Record<string, ModelInfo> {
  const merged: Record<string, ModelInfo> = { ...catalog }
  if (!userModels || typeof userModels !== "object") return merged
  for (const [id, userModel] of Object.entries(userModels as Record<string, unknown>)) {
    const fromCatalog = merged[id]
    merged[id] =
      fromCatalog && userModel && typeof userModel === "object"
        ? { ...fromCatalog, ...(userModel as ModelInfo) }
        : (userModel as ModelInfo)
  }
  return merged
}

/** Rename catalog keys to the public ids clients select from. */
function exposeModelCatalog(models: Record<string, ModelInfo>): Record<string, ModelInfo> {
  const exposed: Record<string, ModelInfo> = {}
  for (const [id, info] of Object.entries(models)) exposed[exposedModelId(id)] = info
  return exposed
}

export function applyConfigHook(cfg: {
  provider?: Record<string, unknown>
  small_model?: string
}): void {
  try {
    if (!cfg || typeof cfg !== "object") return
    cfg.provider ??= {}

    const persisted = loadPersistedModels()
    const persistedModels = persisted?.config.models
    const catalog = exposeModelCatalog(
      persistedModels && Object.keys(persistedModels).length > 0
        ? persistedModels
        : DEVECO_DEFAULTS.provider.models,
    )

    const existing = cfg.provider[PROVIDER_ID]
    if (!existing) {
      const provider: ProviderInfo = {
        name: "DevEco Code",
        npm: "@ai-sdk/openai-compatible",
        api: PROXY_BASE_URL,
        env: [],
        options: { apiKey: OAUTH_DUMMY_KEY, baseURL: PROXY_BASE_URL },
        models: { ...catalog },
      }
      cfg.provider[PROVIDER_ID] = provider
    } else if (typeof existing === "object") {
      // A user-owned entry keeps its own fields (baseURL, options, …); only the
      // model list is merged into it. Rename legacy bare ids before merging so
      // an existing `GLM-5.3` override lands on the exposed `GLM-5.3-DevEco`.
      const entry = existing as Record<string, unknown>
      const userModels =
        entry.models && typeof entry.models === "object"
          ? exposeModelCatalog(entry.models as Record<string, ModelInfo>)
          : entry.models
      entry.models = mergeModels({ ...catalog }, userModels)
    }

    // opencode resolves the small model from this top-level field (the DevEco
    // fork reads task_default_model_map directly), so pointing it at the
    // cloud's declared model keeps title generation and similar side-tasks on
    // the model DevEco intends. A user-set small_model wins.
    const small = persisted?.taskMap?.small_model
    if (small && typeof small === "string" && !cfg.small_model) {
      cfg.small_model = `${PROVIDER_ID}/${exposedModelId(small)}`
    }
  } catch (err) {
    log.error("config hook failed", { error: String(err) })
  }
}

// ---------------------------------------------------------------------------
// auth.loader (forward-compat fallback) — injects the Bearer token directly
// when opencode loads plugin auth. Used by opencode versions that support
// external plugin auth; otherwise unused (the proxy is the live path).
// ---------------------------------------------------------------------------

function isOAuthLike(v: unknown): v is {
  type: "oauth"
  access?: string
  refresh?: string
  expires?: number
} {
  return !!v && typeof v === "object" && (v as Record<string, unknown>).type === "oauth"
}

function buildAuthedFetch(
  getAuth: () => Promise<unknown>,
  persistAuth: (a: string, r: string, e: number) => Promise<void>,
) {
  return async function devEcoFetch(
    requestInput: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.delete("authorization")
        init.headers.delete("Authorization")
      } else if (Array.isArray(init.headers)) {
        init.headers = init.headers.filter(([k]) => k.toLowerCase() !== "authorization")
      } else {
        const h = { ...init.headers }
        delete h["authorization"]
        delete h["Authorization"]
        init.headers = h as Record<string, string>
      }
    }

    const current = await getAuth()
    if (!isOAuthLike(current)) return envFetch(requestInput as RequestInfo, init)

    if (!current.access || (current.expires ?? 0) < Date.now()) {
      const jwtToken = await tokenStore.load()
      if (jwtToken) {
        const refreshed = await loginService.refreshToken(jwtToken)
        if (refreshed?.accessToken) {
          const exp = Date.now() + ACCESS_TOKEN_EXPIRES_MS
          await persistAuth(refreshed.accessToken, refreshed.refreshToken, exp)
          current.access = refreshed.accessToken
          if (current.refresh !== undefined) current.refresh = refreshed.refreshToken
          current.expires = exp
        } else {
          return new Response(
            JSON.stringify({ error: "Token refresh failed. Please re-login." }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          )
        }
      } else {
        return new Response(
          JSON.stringify({ error: "DevEco login expired. Please re-login." }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        )
      }
    }

    const headers = new Headers()
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => headers.set(k, v))
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) if (v !== undefined) headers.set(k, String(v))
      } else {
        for (const [k, v] of Object.entries(init.headers))
          if (v !== undefined) headers.set(k, String(v))
      }
    }
    if (current.access) headers.set("authorization", `Bearer ${current.access}`)
    headers.set("lang", normalizeClientLanguage(headers.get("x-opencode-language") ?? undefined))

    let finalInput: RequestInfo | URL = requestInput
    let convKey = crypto.randomUUID().replace(/-/g, "")
    let upstreamModel = ""
    let streamBody = false
    let bodyForFetch: string | undefined

    if (typeof init?.body === "string") {
      try {
        const parsed = JSON.parse(init.body) as Record<string, unknown>
        let modelRewritten = false
        if (typeof parsed.model === "string") {
          upstreamModel = parsed.model
          const upstream = upstreamModelId(upstreamModel)
          if (upstream !== upstreamModel) {
            parsed.model = upstream
            upstreamModel = upstream
            modelRewritten = true
          }
        }
        if (parsed.stream === true) streamBody = true

        const explicit =
          headers.get("x-deveco-session") ||
          headers.get("x-session-affinity") ||
          headers.get("x-session-id")
        convKey = (explicit && normalizeAffinityId(explicit)) || conversationKey(parsed)

        // Same DevEco quirks as the proxy: role/token-cap/tool_choice rewrites
        // and the transparent vision fallback.
        const normalized = normalizeOpenAIChatBody(parsed)
        const routing = applyVisionRouting(normalized.body)
        if (routing) {
          upstreamModel = routing.upstreamModel
          if (routing.rerouted || routing.imagesStripped || normalized.changed || modelRewritten) {
            bodyForFetch = JSON.stringify(routing.body)
          }
        }

        if (!streamBody) {
          const url =
            requestInput instanceof URL
              ? new URL(requestInput.toString())
              : new URL(
                  typeof requestInput === "string"
                    ? requestInput
                    : (requestInput as Request).url,
                )
          url.pathname = url.pathname
            .replace(/\/$/, "")
            .replace(/\/chat\/completions$/, "/no-stream/chat/completions")
          finalInput = url
        }
      } catch {
        /* ignore */
      }
    }

    let chatId = sessionChatIdMap.get(convKey)
    if (!chatId) {
      // Bound the map like the proxy's chatIdFor: a long-lived process would
      // otherwise accumulate one entry per conversation forever.
      if (sessionChatIdMap.size >= 500) {
        sessionChatIdMap.delete(sessionChatIdMap.keys().next().value!)
      }
      chatId = crypto.randomUUID().replace(/-/g, "")
      sessionChatIdMap.set(convKey, chatId)
    }
    const incomingTask = headers.get("x-deveco-task")
    const taskId = (incomingTask && normalizeAffinityId(incomingTask)) || newUpstreamTaskId()
    const sessionId = upstreamSessionId(convKey)
    headers.set("Chat-Id", chatId)
    headers.set("Session-Id", sessionId)
    headers.set("x-deveco-session", sessionId)
    headers.set("x-deveco-task", taskId)
    headers.set("x-deveco-client", `deveco-code@${PLUGIN_VERSION}`)
    const agentName = headers.get("x-deveco-agent")
    // Custom agent names may be non-ASCII; the gateway expects the same
    // encodeURIComponent convention as x-deveco-directory.
    headers.set("x-deveco-agent", agentName ? encodeAgentName(agentName) : "build")
    if (!headers.has("x-deveco-project")) headers.set("x-deveco-project", defaultProjectId())
    headers.set("User-Agent", `deveco/${PLUGIN_VERSION}`)

    const initForFetch: RequestInit = { ...init, headers }
    if (bodyForFetch !== undefined) initForFetch.body = bodyForFetch

    void getDevecoProviderConfig(current.access ?? "").catch((err) => {
      log.warn("background model refresh failed", { error: String(err) })
    })

    const directToUpstream = !isProxyUrl(requestInput)
    const token = current.access ?? ""
    const release = () => exitQueue(sessionId, chatId, upstreamModel, token, taskId)

    let response: Response
    try {
      response = await envFetch(finalInput as RequestInfo, initForFetch)
    } catch (err) {
      if (directToUpstream && upstreamModel) release()
      throw err
    }

    if (!directToUpstream || !upstreamModel) return response

    // For streams, release the queue slot only when the body has been fully
    // consumed (or the client disconnects), matching the proxy's lifecycle.
    if (streamBody && response.body) {
      const wrapped = response.body.pipeThrough(
        new TransformStream({
          flush() {
            release()
          },
        }),
      )
      return new Response(wrapped, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }
    release()
    return response
  }
}

// ---------------------------------------------------------------------------
// Plugin export
// ---------------------------------------------------------------------------

export const DevEcoPlugin: Plugin = async (input: PluginInput): Promise<Hooks> => {
  log.info("opencode-deveco plugin LOADED; starting local proxy")

  // Start the proxy (fire-and-forget; failures are logged).
  void startProxy().catch(() => {
    /* logged in startProxy */
  })

  const persistAuth = async (a: string, r: string, e: number): Promise<void> => {
    try {
      await input.client.auth.set({
        path: { id: PROVIDER_ID },
        body: { type: "oauth", access: a, refresh: r, expires: e },
      })
    } catch (err) {
      log.error("failed to persist refreshed auth via client.auth.set", {
        error: String(err),
      })
    }
  }

  return {
    config: async (cfg) => applyConfigHook(cfg),
    auth: {
      provider: PROVIDER_ID,
      async loader(getAuth: () => Promise<unknown>, _provider: unknown) {
        const info = await getAuth()
        if (!info) return {}
        return {
          apiKey: OAUTH_DUMMY_KEY,
          fetch: buildAuthedFetch(getAuth as () => Promise<unknown>, persistAuth),
        }
      },
      methods: [
        {
          type: "oauth",
          label: "Login with Huawei DevEco Account",
          async authorize() {
            return {
              url: "",
              instructions: "Opening browser for login...",
              method: "auto" as const,
              async callback() {
                resetModelCache()
                const result = await loginService.login()
                if (!result.success) {
                  return {
                    type: "failed" as const,
                    error: result.unsupportedRegion
                      ? "Sorry, only China site accounts are currently supported"
                      : result.error || "Login failed",
                  }
                }
                return {
                  type: "success" as const,
                  provider: PROVIDER_ID,
                  access: result.userInfo?.accessToken || "",
                  refresh: result.userInfo?.refreshToken || "",
                  expires: Date.now() + ACCESS_TOKEN_EXPIRES_MS,
                }
              },
            }
          },
        },
      ],
    },
  }
}
