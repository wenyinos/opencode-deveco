// Minimal structural contract for the opencode plugin entry. Kept in-tree so
// the package has no dependency on @opencode-ai/plugin; the standalone proxy
// does not load any opencode runtime package.

export interface PluginInput {
  client: {
    auth: {
      set(input: {
        path: { id: string }
        body: { type: "oauth"; access: string; refresh: string; expires: number }
      }): Promise<unknown>
    }
  }
}

export interface ConfigInput {
  provider?: Record<string, unknown>
  small_model?: string
}

export type OAuthAuthorizeResult = {
  url: string
  instructions: string
  method: "auto"
  callback: () => Promise<
    | { type: "success"; provider: string; access: string; refresh: string; expires: number }
    | { type: "failed"; error: string }
  >
}

export interface OAuthMethod {
  type: "oauth"
  label: string
  authorize: () => Promise<OAuthAuthorizeResult>
}

export interface Hooks {
  config?: (cfg: ConfigInput) => void | Promise<void>
  auth?: {
    provider: string
    loader: (getAuth: () => Promise<unknown>, provider: unknown) => unknown
    methods: OAuthMethod[]
  }
}

export type Plugin = (input: PluginInput) => Promise<Hooks>

export interface PluginModule {
  id: string
  server: Plugin
}
