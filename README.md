# opencode-deveco

[![CI](https://github.com/wenyinos/opencode-deveco/actions/workflows/ci.yml/badge.svg)](https://github.com/wenyinos/opencode-deveco/actions/workflows/ci.yml)

English | **[简体中文](./README_zh.md)**

Use **DevEco Code** (Huawei HarmonyOS GLM models) from standard [opencode](https://opencode.ai),
logging in with your Huawei account.

> ⚠️ China site (`siteId=1`) Huawei accounts only, matching upstream DevEco Code.

---

## How it works (important)

opencode's **published binary does not load external plugins' auth hooks**, so we
can't inject DevEco's Bearer token through the plugin system. Instead this
project runs a **small local proxy** that opencode talks to like any OpenAI
endpoint:

```
opencode  ──►  http://127.0.0.1:17128/v2  (this proxy)
                     │  + injects Authorization: Bearer <devEco token>
                     │  + applies DevEco /no-stream URL rule
                     ▼
              https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2
```

The proxy handles: Huawei OAuth login, access-token caching & 30-min refresh,
header injection, and streaming/non-streaming forwarding. Outgoing requests
(login, token refresh, model list, inference) honour `HTTP_PROXY` /
`HTTPS_PROXY` / `NO_PROXY`, so corporate proxies need no extra setup. Verified
end-to-end against opencode `1.17.6` and `1.18.x`.

The opencode plugin (`src/plugin.ts`) is kept for forward-compatibility: on
opencode versions that *do* load plugin auth, its `auth.loader` takes over and
the proxy isn't needed. On current opencode, **the proxy is the live path**.

---

## Prerequisites

- [opencode](https://opencode.ai) installed
- Node 20+
- A Huawei account on the **China** site
- HUAWEI ID sign-in (OAuth) — the built-in DevEco models do not accept API keys. API-key auth still works for third-party providers you configure yourself, but those do not use the DevEco built-in catalog.

---

## Setup

### 1. Install

```bash
git clone <this-repo> opencode-deveco
cd opencode-deveco
npm install            # build dependencies
npm run build          # produces dist/
npm run test           # run tests
npm run lint           # check code style
```

The build yields `dist/proxy.js` (the proxy entry point) and a `scripts/`
folder with the OS autostart files.

### 2. Point opencode at the proxy

Add a `deveco` provider to your `opencode.json` whose `baseURL` is the local
proxy. The `apiKey` is a placeholder — the proxy injects the real token.

```jsonc
{
  "provider": {
    "deveco": {
      "name": "DevEco Code",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:17128/v2",
        "apiKey": "opencode-oauth-dummy-key"
      },
      "models": {
        "GLM-5.1-DevEco": {
          "name": "GLM-5.1-DevEco",
          "reasoning": true,
          "tool_call": true,
          "limit": { "context": 170000, "output": 32000 },
          "modalities": { "input": ["text"], "output": ["text"] }
        }
      }
    }
  }
}
```

> Tip: on opencode builds that load external plugin `config` hooks, also add
> `"opencode-deveco"` to the `plugin` array — it will start the proxy for you
> and inject the provider above automatically.

### 3. Start the proxy

The proxy listens on `127.0.0.1:17128` by default. Override with
`DEVECO_PROXY_PORT=<port>` (and update the `baseURL` in step 2 to match).

**Foreground** (best for first-run / debugging — logs print live to the terminal):

```bash
node dist/proxy.js
```

**Supervised (recommended)** — `npm start` runs the proxy under the supervisor
`dist/daemon.js`, which relaunches it whenever it exits (backoff 1s → 2s → …
capped at 30s, reset after a run that survived 60s). Ctrl+C stops both. Use
`npm run start:proxy` to run the proxy alone.

```bash
npm start                     # supervisor + proxy (foreground, logs to terminal)
npm start -- --port=17129     # arguments are passed through to the proxy
```

**Windows — hidden background process** (no taskbar window; logs → `proxy.log`;
supervised as well):

```powershell
# from the project root
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1
# stop it later (kills the supervisor first, then the proxy):
powershell -ExecutionPolicy Bypass -File scripts\stop-windows.ps1
# without the watchdog:
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1 -NoWatchdog
```

> For autostart on login: create a Task Scheduler task (or a shortcut in the
> Startup folder) that runs the `start-windows.ps1` script.

**Linux / macOS — background process:**

```bash
nohup node dist/proxy.js > proxy.log 2>&1 &
```

**Linux — systemd user service (autostart + auto-restart):**

```bash
mkdir -p ~/.config/systemd/user
cp scripts/opencode-deveco.service ~/.config/systemd/user/
# edit ExecStart / WorkingDirectory in the copied file to your install path
systemctl --user daemon-reload
systemctl --user enable --now opencode-deveco
journalctl --user -u opencode-deveco -f   # follow logs
```

> The systemd unit enables lingering-free autostart on login. For boot-time
> autostart (before login) run `loginctl enable-linger $USER`. systemd already
> restarts the process (`Restart=on-failure`), so keep running `dist/proxy.js`
> here — no need to stack `daemon.js` on top.

**macOS — launchd user agent (autostart + auto-restart):**

```bash
mkdir -p ~/Library/LaunchAgents
cp scripts/com.opencode-deveco.proxy.plist ~/Library/LaunchAgents/
# edit the node / project / log paths in the copied file
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.opencode-deveco.proxy.plist
tail -f ~/Library/Logs/opencode-deveco.log   # follow logs
# stop: launchctl bootout gui/$(id -u)/com.opencode-deveco.proxy
```

> Keep it a LaunchAgent rather than a LaunchDaemon — agents run inside your
> logged-in GUI session, which is what lets the automatic browser login work.
> launchd starts with a bare `PATH` and never reads your shell profile, so the
> plist needs the absolute path to `node` (`which node`).

### 4. Log in

Open `http://127.0.0.1:17128/v2/login` **in a browser** — it redirects straight
to the Huawei OAuth page. It returns immediately (302) rather than holding the
connection open, so from a script you get the URL back instead:

```bash
curl http://127.0.0.1:17128/v2/login
# → {"login_url":"https://cn.devecostudio.huawei.com/console/DevEcoIDE/apply?port=10101&..."}
curl http://127.0.0.1:17128/v2/status   # poll until {"logged_in":true,...}
```

If you send a request while logged out, the proxy tries to open a browser for
you and answers that request with `401` plus the same login URL — complete the
sign-in, then retry. (Running as a background service with no desktop session,
the automatic open can't work; use the URL from the `401` or from `/v2/login`.)

#### Logging in on a headless server

Huawei sends the browser back to `http://127.0.0.1:<port>/callback`, and that
listener binds loopback only — so the browser and the listener need a shared
localhost. An SSH tunnel gives them one:

```bash
# from your desktop; keep it open for the whole login
ssh -L 10101:127.0.0.1:10101 -L 17128:127.0.0.1:17128 user@server
```

Then open `http://127.0.0.1:17128/v2/login` in your **desktop** browser and sign
in; the callback travels down the tunnel and the credentials land on the server.

> The callback port is not always 10101 — it falls back to 34567-34570 when
> taken. Forward whichever port the login URL's `port=` names.

Both ports bind loopback and the proxy has no authentication of its own, so a
tunnel is the intended way in — don't expose the port instead.

---

## Verify

```bash
opencode models                                # should list deveco/GLM-5.1-DevEco and deveco/GLM-5.3-DevEco
opencode run "say hi" -m deveco/GLM-5.1-DevEco # real request through the proxy
```

> The exposed ids are **`GLM-5.1-DevEco` / `GLM-5.3-DevEco`** — Huawei's
> deployed variants, not the public Zhipu models. The proxy accepts the old
> bare ids (`GLM-5.1` / `GLM-5.3`) for compatibility, but the model list and
> docs use the `-DevEco` names. If you see `ProviderModelNotFoundError` with
> `suggestions: ["GLM-5.1-DevEco"]`, switch to that name.

### About the channel models

The DevEco channel serves Ascend-quantized deployments, not the public Zhipu
checkpoints. The ModelScope cards describe the two versions:

| Exposed id | Channel model | Params | Weights | Quantization |
|---|---|---:|---:|---|
| `GLM-5.3-DevEco` | [`Eco-Tech/GLM-5.3-w8a8c8`](https://www.modelscope.cn/models/Eco-Tech/GLM-5.3-w8a8c8) | 755.71B | ~764 GB | W8A8C8: INT8 weight (per-channel), INT8 activation (per-token dynamic), INT8 KV cache (per-tile 128) |
| `GLM-5.1-DevEco` | [`Eco-Tech/GLM-5.1-w4a8`](https://www.modelscope.cn/models/Eco-Tech/GLM-5.1-w4a8) | 395.82B | ~420 GB | W4A8 (the card does not expand the quantization recipe) |

- Both are Ascend deployments. GLM-5.3 uses msModelSlim + QuaRot and is validated with vLLM-Ascend on Atlas A2/A3; GLM-5.1 is validated on Atlas 800T A3 with vLLM-Ascend.
- Both ModelScope repositories are MIT-licensed. The base models keep their own licenses: GLM-5.3's original weights follow the ZhipuAI repository terms, and GLM-5.1's base is `zai-org/GLM-5.1`.
- The cards do not declare a context or output limit for this channel. The 170,000 / 32,000 values in this README come from DevEco's `modelConfig`, not from the model cards.
- GLM-5.1's card reports GPQA 87.3 against 86.2 official; GLM-5.3's card leaves the precision and deployment sections "to be added".

---

## Proxy endpoints

| Method & path | Purpose |
|---|---|
| `POST /v2/chat/completions` | OpenAI-compatible — forwarded to DevEco (non-streaming by default; an explicit `"stream": true` opts into SSE) |
| `POST /anthropic/v1/messages` | Anthropic Messages API — auto-translated to/from OpenAI |
| `GET  /v2/models` | DevEco model list (dynamic, static fallback; 1-hour cache TTL), with `context_length` / `max_output_tokens` |
| `GET  /v2/login` | 302 → Huawei OAuth page (returns `{login_url}` to non-redirecting clients) |
| `GET  /v2/status` | `{ logged_in, user, expires_in_ms }` |
| `GET  /v2/logout` | clear stored credentials |

> All endpoints also work without the `/v2` prefix (e.g. `GET /status`).

---

## Measured context limits (2026-09-17)

Measured with a **needle-in-haystack** probe: a random code buried ~30% into a
long filler prompt and asked back verbatim. `usage.prompt_tokens` from the
response is the authoritative upstream count; sizes start at ~2.5K tokens and
grow ~1.25× per step.

| Model | Declared `context_window` | Measured pass | Measured reject | Verdict |
|---|---|---|---|---|
| `deepseek-v4-flash` | not declared (absent from the model list) | 1,042,769 tokens (~85 s) | 1,044,994 → `400 OverLimitRequestBody` | hard cap **1,044,480** tokens (≈1020K) |
| `GLM-5.3-DevEco` (upstream `GLM-5.3`) | 170,000 | 198,197 tokens (116 s) | 209,880 → `403 ModelServiceError` | effective **≈200K** |
| `GLM-5.1-DevEco` (upstream `GLM-5.1`) | 170,000 | 198,192 tokens (49 s) | 204,110 → `403 ModelServiceError` | effective **≈200K** |

- **`deepseek-v4-flash` enforces a hard cap** and names it in the error:
  `the prompt length 1044994 must less than the maximum input length 1044480`.
  Crossing the line is a plain `400`, so the boundary is crisp.
- **GLM-5.x reports no length error.** It answers `403 ModelServiceError`
  (`Built-in model service is currently overloaded` / `Full inference timed
  out`) after ~35 s — a fast rejection, not a genuine timeout. 198K passes
  consistently, 204K and above fails consistently, so ≈200K is an **observed**
  ceiling rather than a declared one. Leave headroom in practice (~190K for
  GLM-5.1-DevEco, ~180K for GLM-5.3-DevEco — the latter already takes 116 s at
  198K).
- GLM tokenizes the same text more cheaply (~1.17 tokens/word vs deepseek's
  1.23), yet its usable window is an order of magnitude smaller.
> The channel currently declares **170,000 context / 32,000 max output** for
> both `GLM-5.1-DevEco` and `GLM-5.3-DevEco`. That is lower than the public Zhipu specs
> (5.1: 200K/131K, 5.3: 1M/131K); the static fallback and example config use
> the channel's numbers.

- **`deepseek-v4-flash` is a hidden model**: it appears neither in
  `GET /v2/models` nor in the upstream `modelConfig` (which only lists
  upstream ids `GLM-5.3` / `GLM-5.1` / `Qwen3_5_397B_A17B_w8a8_single`). Clients that build
  their model list dynamically will not see it — pin the model name by hand.
  The proxy does not gate model names, but the upstream publishes no metadata
  for it (context, modalities, tiers), which is why it stays out of the default
  list. To enable it explicitly (opencode shown), add to
  `~/.config/opencode/opencode.json`:

  ```json
  "provider": {
    "deveco": {
      "models": {
        "deepseek-v4-flash": {
          "name": "DeepSeek V4 Flash (1M)",
          "limit": { "context": 1044480, "output": 32000 }
        }
      }
    }
  }
  ```

  `context` is the measured hard cap above; `output` is not declared upstream,
  so 32000 (the GLM tier) is used as a starting point. Its reasoning arrives on
  `reasoning_content` natively — no flag needed, unlike GLM.
- **The proxy did not crash under this load**: 50+ calls with single request
  bodies of ~4 MB all returned normal HTTP responses; the only 5xx came from an
  upstream disconnect while two huge requests ran in parallel
  (`upstream fetch failed`), and the proxy answered `500` and kept serving.
- To reproduce: trust `usage.prompt_tokens`, start at 2K and grow ~1.25× per
  step until rejected; moving the needle toward the end (~90%) additionally
  checks that the tail is read in full.

---

## Claude Code integration

The proxy also speaks the **Anthropic Messages API** (`POST /anthropic/v1/messages`),
auto-translating requests to OpenAI Chat Completions format for DevEco. This
lets [Claude Code](https://docs.anthropic.com/en/docs/claude-code) use DevEco
models directly.

Set these environment variables before launching Claude Code:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:17128/anthropic
export ANTHROPIC_API_KEY=opencode-oauth-dummy-key
export ANTHROPIC_MODEL=GLM-5.1-DevEco
```

Then start Claude Code normally. Streaming, tool use, thinking blocks and image
content are all supported.

---

## Logs & observability

The proxy logs to stdout (info) and stderr (warn/error) — the terminal when run
in the foreground, or wherever you redirected it. Each request produces a pair of
lines:

```
[2026-06-14T16:53:24.999Z] [INFO] -> POST stream model=GLM-5.1-DevEco
[2026-06-14T16:53:27.150Z] [INFO] <- 200 2151ms in=2677 out=7 model=GLM-5.1-DevEco (backend: GLM5_1_W4A8-1.0.0)
```

`in=`/`out=` are prompt and completion tokens, and the trailing `backend:` is the
DevEco model that actually served the request. Session events (token refresh,
`401` retries, login) are logged too.

Verbosity via env: `DEVECO_LOG_LEVEL=debug|info|warn|error` (default `info`).

> opencode's own logs (`~/.local/share/opencode/log/`) only show the request
> hitting `http://127.0.0.1:17128/v2` — they don't see DevEco-side details. The
> proxy log is where the real DevEco call trace lives.

---

## Token storage & refresh

| Credential | Location | Notes |
|---|---|---|
| `accessToken` (30 min) | in-memory in the proxy | auto-refreshed on the next request |
| `jwtToken` (long-lived refresh credential) | `~/.config/opencode/opencode-deveco/jwt.json` | plain JSON, `0600`; override dir with `XDG_CONFIG_HOME`/`OPENCODE_CONFIG_DIR` |
| country/region (not a credential) | `~/.config/deveco/country.region.xml` | written on a successful login for DevEco Studio; atomic write, failures only logged |

### Do I need to log in again when the token expires / after a reboot?

**No**, in almost all cases — browser login is only needed when the long-lived
`jwtToken` itself expires (days/weeks). Three cases:

| Scenario | Re-login? | What happens |
|---|---|---|
| `accessToken` expires (every 30 min) | ❌ No | The proxy silently refreshes it with the stored jwtToken — no browser, no action. A second safety net: if DevEco returns `401` mid-request, the proxy refreshes once and retries. |
| Machine / proxy restart | ❌ No | On startup the proxy reads `jwt.json` and refreshes to restore the session headlessly (`GET /v2/status` → `logged_in:true`). You only need to **restart the proxy process** (`node dist/proxy.js`); consider adding it to your OS autostart. |
| `jwtToken` also expires | ⚠️ Yes | When the long-lived jwtToken is no longer valid server-side, refresh fails. The next request then auto-triggers browser login, or run `curl http://127.0.0.1:17128/v2/login` manually. |

On startup the proxy tries to restore a session from the stored jwtToken
(refresh-on-boot). If that fails it waits for the next request to trigger
browser login.

---

## Limitations

- **China site only.** Non-CN `siteId` values are rejected.
- **Proxy must be running** for opencode to reach DevEco (current opencode
  doesn't load external plugin auth). Run it as a background service / startup
  task.
- **Plain-JSON jwtToken storage** (no encryption). Swap `JsonTokenStore` for an
  encrypted impl if needed — only `token-store.ts` changes.
- **One proxy instance per account.** A second process sharing the same
  `jwt.json` cannot refresh — DevEco appears to invalidate the previous refresh
  when another one succeeds — and it will fall back to a browser login.
- **Default port 17128** is not configurable via opencode; change it via
  `DEVECO_PROXY_PORT` and update the provider `baseURL`.

---

## Recent improvements

Long Claude Code sessions used to break after a few rounds; the fixes for that
and for login are the recent bulk of the work. `git log` has the reasoning
behind each.

- **Session ids are normalized for the gateway** — ZCode sends a 36-character
  UUID in `x-session-id`; DevEco rejects a `Session-Id` longer than 32
  characters. The proxy now compacts UUIDs (and hashes anything longer) to a
  32-char id, so ZCode and opencode both work.
- **Models are exposed under DevEco-specific names** — the model list and
  injected catalog use `GLM-5.1-DevEco` / `GLM-5.3-DevEco`, making clear these
  are Huawei-deployed variants rather than public Zhipu models. The bare
  upstream ids are still accepted as aliases and stay on the wire.
- **Channel limits are visible and enforced** — `/v2/models` reports
  `context_length: 170000` and `max_output_tokens: 32000` for GLM-5.1-DevEco/5.3-DevEco.
  A larger `max_tokens` is clamped to 32K, and explicit over-limit upstream
  errors get a hint naming the channel limit. GLM's 403 `ModelServiceError` is
  left alone: it can mean overload as well as a length overflow.
- **Context overflow triggers auto-compaction** — DevEco reports a full context
  as HTTP 200 + SSE `event: error` with `type: OverLimitRequestBody` and code
  `400` on streaming turns, and as an HTTP 400 body of the same shape on
  non-streaming turns. The proxy rewrites both to the standard
  `context_length_exceeded` / `invalid_request_error` shape (adding an English
  phrase clients recognize when only the localized message survives), so
  opencode/ZCode compact automatically instead of showing an unknown error. The
  Anthropic path emits the corresponding `invalid_request_error` event.
- **Gateway headers follow the upstream contract** — inference and
  `exitSessionQueue` now send `x-deveco-session` / `x-deveco-task` /
  `x-deveco-client`; the same per-turn task id is used on both calls, and
  `x-deveco-project` / `x-deveco-parent-session` pass through when present.
  The legacy `Chat-Id` / `Session-Id` headers are kept for compatibility.
- **Vision fallback moved to the current model** — the old
  `Qwen3_VL_235B_A22B_Instruct` now rejects image requests with a 400
  content-schema error. The fallback is now
  `Qwen3_5_397B_A17B_w8a8_single` (verified with a real image request).
- **Headers match the official CLI shape** — `User-Agent` is `deveco/<version>`,
  `x-deveco-project` gets a 40-hex value (derived from the working directory,
  override with `DEVECO_PROJECT_ID`), session ids use the `ses_` prefix, task
  ids use `msg_`, `x-deveco-agent` defaults to `build` (client value wins), and
  `lang` follows `x-opencode-language` (`cn`/`en`). Remaining differences:
  `x-deveco-client` carries this project's version, Improvement defaults to
  `false` for privacy, and undici adds `accept-language` / `sec-fetch-mode`.
- **Corporate proxies work** — `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` are
  honoured on every outgoing request (login, token refresh, model list,
  inference) through undici. `NO_PROXY` is respected; no extra setup behind a
  company proxy.
- **Improvement telemetry is opt-in** — `X-DevEco-Improvement-Enabled` is now
  `false` unless `DEVECO_TOOL_IMPROVEMENT=1`, matching the official client's
  "no consent means no" contract.
- **Non-China accounts are refused at login** — a non-CN `nationalCode` fails
  the login with an actionable message, instead of a successful sign-in that
  breaks on the first turn.
- **Country/region file for DevEco Studio** — a successful login writes
  `~/.config/deveco/country.region.xml` (atomic write, Windows-sharing retry);
  a failed write is logged and never turns a successful login into a failed one.
- **Readable network failures** — DNS, proxy, TLS and connection failures now
  say what to check instead of surfacing a bare `fetch failed`.
- **Static fallback refreshed** — when the dynamic catalog cannot be fetched,
  the fallback list now includes `GLM-5.3-DevEco` alongside `GLM-5.1-DevEco`.
- **Idle-based upstream timeout** — a turn is cut only after DevEco goes *silent*
  for 120s, instead of a 60s cap on its total length that killed long
  conversations. Interrupted streams now emit a real Anthropic `error` event
  rather than truncating.
- **Forced tool choice works** — `tool_choice: {"type":"tool"}` used to fail the
  whole request; DevEco only accepts the enum form.
- **`max_tokens` is honoured** — it was silently dropped on the Anthropic path.
- **Stable Chat-Id per conversation** — keyed on the conversation's *first user
  message* (not `messages[0]`, which is the system prompt on the OpenAI wire
  format), so a volatile system prompt (current time, cwd, …) can't mint a new
  DevEco session every turn and trip the upstream session limit. Clients can
  pin a session explicitly with `x-session-id` / `x-deveco-session` /
  `x-session-affinity`, or opt into system-scoped keys with
  `DEVECO_SESSION_KEY_MODE=system-first`. The queue slot is released via
  `exitSessionQueue` when a turn ends.
- **Honest `logged_in`** — `/v2/status` reports `logged_in:true` as long as
  credentials exist and can be silently refreshed, not only while the current
  access token is unexpired (it expires every 30 minutes).
- **Client disconnects release the upstream** — a dropped SSE/HTTP client
  cancels the upstream read loop instead of draining the backend connection
  into a dead pipe, and a client that leaves while its request is still queued
  is dropped from the queue (no upstream turn at all, and no cooldown charged to
  the requests behind it); graceful shutdown no longer hangs on long-lived
  streams (5s grace, then force-close).
- **Reasoning no longer leaks into the answer** — DevEco's GLM models write
  their thinking into `content` (closed by a stray `</think>`, with no opening
  tag), so clients rendered the scratchpad as part of the reply. The proxy now
  asks the upstream to report reasoning on its own channel: `reasoning_content`
  on the OpenAI endpoint, a standard `thinking` block on the Anthropic one, with
  clean content either way. Assistant messages that still carry such a
  scratchpad are cleaned before forwarding, so pollution can't accumulate over
  turns. The thinking *level* is untouched — `reasoning_effort` (and the
  Anthropic thinking-budget mapping) passes through and still takes effect.
- **Reasoning tiers are switchable** — the tiers the cloud declares per model
  (`GLM-5.3-DevEco`: `low/high/max`, default `high`) become opencode model variants
  (`Ctrl+T`) and the declared default rides every request. A client tier outside
  that list is snapped onto the nearest declared one: measured, `GLM-5.3-DevEco`
  `medium` used to land on the *heaviest* tier (352 chars of reasoning against
  103 for `high`) and now lands on `high`. A value the proxy cannot map at all
  (unknown vocabulary, a non-string, or an empty value) is dropped so the
  upstream default applies — it is never forwarded to the validator. A model
  that declares no tiers (`GLM-5.1-DevEco`) keeps the standard OpenAI tiers
  unchanged and still maps `none`/`off` to a disabled-thinking request.
- **The model list reaches opencode by itself** — a successful fetch is
  persisted (`<config>/opencode-deveco/models.json`, 0600, atomic write) and
  injected at startup, so the picker lists every cloud model with its context
  limit, tiers and modalities; models already written into `opencode.json` are
  merged (your fields win, cloud metadata fills the rest). `small_model`
  follows the cloud as well.
- **Text-only detection follows the upstream config** — which models need the
  vision fallback is derived from the upstream `input_modalities` (cached with
  the model list for an hour), so a model the upstream adds is routed correctly
  without a code change; a built-in list still covers cold starts.
- **Region and identity gates, as the official client** — a European timezone
  (including the Russian/Central-Asian zones the upstream groups with it) gets
  `451` with the official wording, a non-China account gets `403`, and an
  account without HUAWEI real-name verification is told to complete it instead
  of failing upstream; verified accounts pay nothing extra.
- **Refresh/logout race guards** — signing out invalidates a login exchange
  still in flight, so tokens can no longer be written back after a logout, and
  a refresh re-checks that the stored jwtToken has not changed.
- **Turns run one at a time** — `DEVECO_MAX_CONCURRENCY` (default `1`) caps how
  many upstream generations may run at once, so a burst queues in arrival order
  instead of tripping DevEco's per-account throttle.
- **Queued requests can cool down** — `DEVECO_QUEUE_COOLDOWN_SEC` (default `1`,
  fractions allowed; `0` switches it off) pauses that many seconds before a
  request that had to queue is admitted, so burst-adjacent turns don't hit the
  backend back-to-back. A request that finds a free slot still starts
  immediately, and the cooling slot stays reserved for the waiter so a
  latecomer can't take it.
- **The queue is bounded** — at most `DEVECO_MAX_QUEUE` (default `3`) requests
  may wait for a slot; anything beyond that is refused on the spot with `429`
  (`rate_limit_error`) instead of stacking up behind a long turn, so a burst
  can't become an endless backlog. `0` means "never queue": no free slot, no
  waiting. A refused request takes no slot and doesn't disturb the waiters
  already queued.
- **Turns hand over cleanly** — a finished turn's slot is passed to the next
  queued turn only once DevEco confirms the server-side queue slot is released
  (`exitSessionQueue`), capped at 3s so a wedged release call can't stall the
  queue. Metadata endpoints (`/v2/status`, `/v2/models`, `/v2/login`,
  `/v2/logout`) never queue at all: they are reads, not generations.
- **Bounded request bodies** (128 MB) and `POST`-only chat forwarding.
- **Non-blocking login** — `/v2/login` redirects immediately, and requests made
  while logged out fail fast with the login URL instead of hanging.
- **Graceful shutdown**, **hourly model-list refresh**, **`fetch` everywhere**
  (the custom `HttpClient` is gone), **lint + tests**, and an optional `/v2`
  prefix on every endpoint.

---

## Troubleshooting

- **`opencode run ... -m deveco/glm-5` fails with connection refused** → the
  proxy isn't running. Start it (`node dist/proxy.js`).
- **First request opens a browser and returns `401`** → that's expected when
  logged out: the proxy starts the login in the background rather than making
  you wait for it. Finish the Huawei login and retry; the next 30 minutes are
  headless.
- **`401` after a while** → access token expired and refresh failed (jwtToken
  no longer valid server-side). Hit `/v2/login` again.
- **A long turn ends with `Upstream stream ended early`** → DevEco went quiet for
  120s mid-answer. Retry; if it repeats, the conversation is likely too large for
  the model's context and needs compacting.
- **`opencode models` shows no deveco models** → check the `provider.deveco`
  entry exists in `opencode.json` (this is config-driven, not plugin-driven).
- **Non-streaming requests time out** → DevEco's `/no-stream` endpoint can be
  slow; send `"stream": true` to opt back into streaming. The proxy defaults
  OpenAI requests to non-streaming (only an explicit `stream: true` enables
  SSE); opencode always sends `stream: true`, so it is unaffected.

---

## Project layout

| File | Purpose |
|---|---|
| [`src/proxy.ts`](./src/proxy.ts) | local proxy server (the live auth+forward path) |
| [`src/plugin.ts`](./src/plugin.ts) | opencode plugin (proxy lifecycle + forward-compat auth hook) |
| [`src/anthropic-transform.ts`](./src/anthropic-transform.ts) | Anthropic Messages ↔ OpenAI Chat protocol translation |
| [`src/auth-login.ts`](./src/auth-login.ts) | `LocalAuthServer` + `LoginService` (Huawei OAuth flow) |
| [`src/token-store.ts`](./src/token-store.ts) | jwtToken JSON persistence |
| [`src/models.ts`](./src/models.ts) | dynamic model list fetch + static fallback (1-hour cache TTL) |
| [`src/config.ts`](./src/config.ts) | constants, defaults, endpoints |

See [`DevEco-OpenCode-Plugin-Plan.md`](./DevEco-OpenCode-Plugin-Plan.md) for the
original design notes (written before the proxy pivot).

---

## License

MIT
