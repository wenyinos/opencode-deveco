# opencode-deveco

[![CI](https://github.com/wenyinos/opencode-deveco/actions/workflows/ci.yml/badge.svg)](https://github.com/wenyinos/opencode-deveco/actions/workflows/ci.yml)

**[English](./README.md)** | 简体中文

在普通 [opencode](https://opencode.ai) 中使用 **DevEco Code**（华为 HarmonyOS GLM 系列模型），用华为账号登录。

> ⚠️ 仅支持中国大陆站点（`siteId=1`）华为账号，与 DevEco Code 上游一致。

---

## 工作原理（重要）

opencode 的**发布二进制不加载外部插件的 auth hooks**，所以无法通过插件系统注入 DevEco 的 Bearer token。本项目改用一个**本地小代理**：opencode 把它当作普通 OpenAI 端点来访问。

```
opencode  ──►  http://127.0.0.1:17128/v2  （本代理）
                     │  + 注入 Authorization: Bearer <devEco token>
                     │  + 应用 DevEco /no-stream URL 规则
                     ▼
              https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2
```

代理负责：华为 OAuth 登录、access token 缓存与 30 分钟刷新、请求头注入、流式/非流式转发。已在 opencode `1.17.6` 与 `1.18.x` 上端到端验证通过。

opencode 插件（`src/plugin.ts`）保留作前向兼容：在**会**加载插件 auth 的 opencode 版本上，它的 `auth.loader` 会接管，代理就不需要了。在当前 opencode 上，**代理是真正的生效路径**。

---

## 前置条件

- Node 20+ —— 代理独立运行，不依赖任何 opencode 包
- [opencode](https://opencode.ai)（可选客户端；Claude Code、ZCode 或任何 OpenAI 兼容客户端也可用）
- **中国大陆**站点的华为账号
- 华为账号 OAuth 登录 —— DevEco 内置模型不支持 API Key；API Key 只适用于你自行配置的第三方 provider，不走内置模型目录。

---

## 安装步骤

### 1. 安装

```bash
git clone <this-repo> opencode-deveco
cd opencode-deveco
npm install            # 安装构建依赖
npm run build          # 生成 dist/
npm run test           # 运行测试
npm run lint           # 检查代码风格
```

构建产物是 `dist/proxy.js`（代理入口）与 `scripts/`（各平台自启动脚本）。

### 2. 让 opencode 指向代理

在 `opencode.json` 里加一个 `deveco` provider，`baseURL` 指向本地代理。`apiKey` 是占位符 —— 真实 token 由代理注入。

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
        "GLM-5.3-DevEco": {
          "name": "GLM-5.3-DevEco",
          "reasoning": true,
          "tool_call": true,
          "limit": { "context": 170000, "output": 32000 },
          "modalities": { "input": ["text"], "output": ["text"] }
        },
        "DeepSeek-V4.1-Flash-1017": {
          "name": "DeepSeek-V4.1-Flash-1017",
          "reasoning": true,
          "tool_call": true,
          "limit": { "context": 1048576, "output": 131072 },
          "modalities": { "input": ["text", "image", "video"], "output": ["text"] }
        }
      }
    }
  }
}
```

> 小贴士：如果你的 opencode 构建会加载外部插件的 `config` hook，把 `"opencode-deveco"` 加到 `plugin` 数组里即可 —— 它会自动启动代理并注入上面的 provider 配置。

### 3. 启动代理

代理默认监听 `127.0.0.1:17128`。用 `DEVECO_PROXY_PORT=<端口>` 覆盖（并同步修改第 2 步的 `baseURL`）。

出站请求（登录、token 刷新、模型列表、推理）会读取 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`，企业代理环境下无需额外配置。

**前台运行**（首次运行 / 调试首选 —— 日志实时打印到终端）：

```bash
node dist/proxy.js
```

**带守护进程运行（推荐）**：`npm start` 在监督进程 `dist/daemon.js` 下运行代理，
代理意外退出时自动重启（退避 1s → 2s → … → 最长 30s，稳定运行超过 60s 后退避重置），
Ctrl+C 会一并停止两者。不需要守护时用 `npm run start:proxy` 直接跑代理。

```bash
npm start                     # 守护 + 代理（前台，日志到终端）
npm start -- --port=17129     # 参数会透传给代理
```

**Windows —— 隐藏窗口后台进程**（无任务栏窗口；日志写入 `proxy.log`；同样带守护）：

```powershell
# 在项目根目录执行
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1
# 停止（会先杀守护进程再杀代理）：
powershell -ExecutionPolicy Bypass -File scripts\stop-windows.ps1
# 不要守护时：
powershell -ExecutionPolicy Bypass -File scripts\start-windows.ps1 -NoWatchdog
```

> 开机自启：用任务计划程序（或在"启动"文件夹放一个快捷方式）运行 `start-windows.ps1`。

**Linux / macOS —— 后台进程：**

```bash
nohup node dist/proxy.js > proxy.log 2>&1 &
```

**Linux —— systemd 用户服务（自启 + 自动重启）：**

```bash
mkdir -p ~/.config/systemd/user
cp scripts/opencode-deveco.service ~/.config/systemd/user/
# 编辑复制后的文件里的 ExecStart / WorkingDirectory 为你的实际安装路径
systemctl --user daemon-reload
systemctl --user enable --now opencode-deveco
journalctl --user -u opencode-deveco -f   # 实时看日志
```

> 这个 systemd unit 在用户登录时自启。要实现开机自启（登录前就启动）运行 `loginctl enable-linger $USER`。
> systemd 自身就会重启进程（`Restart=on-failure`），所以这里继续直接运行 `dist/proxy.js`，不必再套一层 `daemon.js`。

**macOS —— launchd 用户代理（自启 + 自动重启）：**

```bash
mkdir -p ~/Library/LaunchAgents
cp scripts/com.opencode-deveco.proxy.plist ~/Library/LaunchAgents/
# 编辑复制后的文件里的 node / 项目 / 日志路径
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.opencode-deveco.proxy.plist
tail -f ~/Library/Logs/opencode-deveco.log   # 实时看日志
# 停止：launchctl bootout gui/$(id -u)/com.opencode-deveco.proxy
```

> 必须用 LaunchAgent 而不是 LaunchDaemon —— agent 跑在你已登录的图形会话里，
> 自动打开浏览器登录才能生效。launchd 不读 shell 配置且 `PATH` 极简，
> 所以 plist 里要写 `node` 的绝对路径（用 `which node` 查）。同样地，launchd
> 自带 KeepAlive 重启，无需再套 `daemon.js`。

### 4. 登录

**用浏览器**打开 `http://127.0.0.1:17128/v2/login`，会直接 302 跳到华为 OAuth 页面。
该端点立即返回、不再挂住连接等回调，所以脚本调用拿到的是登录 URL：

```bash
curl http://127.0.0.1:17128/v2/login
# → {"login_url":"https://cn.devecostudio.huawei.com/console/DevEcoIDE/apply?port=10101&..."}
curl http://127.0.0.1:17128/v2/status   # 轮询直到 {"logged_in":true,...}
```

未登录时发请求，代理会尝试替你打开浏览器，并给这次请求返回 `401` + 同一个登录 URL —
登录完成后重试即可。（作为后台服务运行且没有桌面会话时，自动打开无法生效，
用 `401` 或 `/v2/login` 返回的 URL 手动登录。）

#### 在无头服务器上登录

华为会把浏览器重定向回 `http://127.0.0.1:<端口>/callback`，而这个监听只绑 loopback ——
浏览器和它必须共享同一个 localhost。用 SSH 隧道把两者接起来：

```bash
# 在桌面机器上执行，整个登录过程保持会话开着
ssh -L 10101:127.0.0.1:10101 -L 17128:127.0.0.1:17128 user@server
```

然后用**桌面机器的浏览器**打开 `http://127.0.0.1:17128/v2/login` 完成登录，回调会经隧道
送达服务器，凭证落在服务器上。

> 回调端口不一定是 10101 —— 被占用时会依次退到 34567-34570。按登录 URL 里 `port=`
> 给出的端口转发。

两个端口都只绑 loopback，代理自身也不做任何鉴权，所以走隧道是有意为之的访问方式，不要
直接把端口暴露出去。

---

## 验证

```bash
opencode models                                # 应能看到 deveco/GLM-5.3-DevEco 和 deveco/DeepSeek-V4.1-Flash-1017
opencode run "say hi" -m deveco/GLM-5.3-DevEco # 通过代理发真实请求
```

> 当前对外模型是 **`GLM-5.3-DevEco`**（华为部署的 GLM 变体）和
> **`DeepSeek-V4.1-Flash-1017`**（DeepSeek 的 wire id）。GLM-5.1 已于
> 2026-12-13 从 DevEco 模型目录移除，不再列出；旧的 `GLM-5.1-DevEco` /
> `GLM-5.1` 仍保留兼容映射，但上游已不再提供服务。

### 关于渠道模型

DevEco 渠道当前公开两个模型，均为昇腾部署：

| 对外模型 | 渠道模型 | 参数量 | 权重体积 | 量化 |
|---|---|---:|---:|---|
| `GLM-5.3-DevEco` | [`Eco-Tech/GLM-5.3-w8a8c8`](https://www.modelscope.cn/models/Eco-Tech/GLM-5.3-w8a8c8) | 755.71B | 约 764 GB | W8A8C8：INT8 权重（per-channel）、INT8 激活（per-token 动态）、INT8 KV Cache（per-tile 128） |
| `DeepSeek-V4.1-Flash-1017` | [`YDJaken/DeepSeek-V4.1-Flash-1017-w8a8`](https://www.modelscope.cn/models/YDJaken/DeepSeek-V4.1-Flash-1017-w8a8) | 771.32B（基座 552B MoE） | 仓库约 743 GB / 转换后约 489 GB | W4 权重 / W8 激活：int4 专家权重按 int8 `[out/2, in]` 打包，per-channel 对称 scale，`scale_bias` 做零点补偿 |

- GLM-5.3 用 msModelSlim + QuaRot，在 Atlas A2/A3 上通过 vLLM-Ascend 验证；ModelScope 仓库为 MIT License，原始权重遵循 ZhipuAI 仓库条款。
- DeepSeek-V4.1-Flash-1017 是官方 `deepseek-ai/DeepSeek-V4.1-Flash-1017`（552B MoE、原生 1M 上下文、图文多模态）的社区 w8a8 二次量化版本，面向昇腾 910B/910C 等显存受限平台。模型卡标注 771.32B 参数、Apache-2.0，仓库约 743 GB、转换后约 489 GB；量化保真度尚无系统性公开评测。DevEco 的 `modelConfig` 另外声明支持视频输入，上下文 1,048,576 tokens、最大输出 131,072 tokens，思考档位 `low` / `high` / `max`（默认 `high`）。
- 模型卡的昇腾部署说明：int4 专家权重每卡约 35 GB，单卡 KV Cache 从 2.85 GiB 提升到 10.84 GiB，1M token 口径下最大并发最高提升 4.29 倍。
- 模型卡给出的基座基准：DeepSWE v1.1 77.0、Terminal-Bench 4.0 42.3、Apex Bench v1.1 72.1。
- GLM 的 170,000 / 32,000 来自 DevEco 的 `modelConfig`，不是模型卡。
- **GLM-5.1 已下线**：2026-12-13 从 `modelConfig` 移除。旧 id 仍保留兼容映射，但上游已不再提供服务。

---

## 代理端点

| 方法 & 路径 | 用途 |
|---|---|
| `POST /v2/chat/completions` | OpenAI 兼容 — 转发到 DevEco（默认非流式；显式 `"stream": true` 才走 SSE 流式） |
| `POST /anthropic/v1/messages` | Anthropic Messages API — 自动转换为 OpenAI 格式 |
| `GET  /v2/models` | DevEco 模型列表（动态获取，失败回退静态；1 小时缓存 TTL），含 `context_length` / `max_output_tokens` |
| `GET  /v2/login` | 302 跳转到华为 OAuth 页面（不跟随重定向的客户端会拿到 `{login_url}`） |
| `GET  /v2/status` | `{ logged_in, user, expires_in_ms }` |
| `GET  /v2/logout` | 清除已存凭证 |

> 所有端点均可省略 `/v2` 前缀（如 `GET /status`）。

---

## 识图自动路由（文本模型的视觉补充）

`GLM-5.3-DevEco` 是文本模型，带图片的请求会被上游拒绝（HTTP 403）；`DeepSeek-V4.1-Flash-1017` 本身支持文本/图片/视频输入，不需要这层兜底。代理为 GLM 内置了**透明识图转发**，无需修改 opencode 配置：

- **哪些模型算"文本-only"由上游模型配置自动判定**：代理读取 `modelConfig` 返回的 `input_modalities`，只声明 `["text"]` 的模型即视为文本模型（随模型列表缓存 1 小时）。上游新增模型或调整模型能力时无需改代码；模型配置尚不可用（冷启动、离线、未登录）时回退内置列表 `GLM-5.3`（上游 id）；
- 请求模型是文本-only、且**最新一条用户消息含图片**时，代理自动改用视觉模型 `Qwen3_5_397B_A17B_w8a8_single` 转发，响应原样返回，客户端无感知；
- 下一轮没有新图片时自动回到原模型，历史消息里的旧图片会被替换为 `[图片]` 占位符（上轮视觉模型得出的文字结论仍在历史里），避免文本模型再次报 403；
- 转发到视觉模型时会移除 `tools` / `tool_choice` —— 该模型不输出结构化工具调用，直接以文字描述图片；
- OpenAI 端点与 Anthropic 端点都适用，流式/非流式都支持。

日志中可看到路由动作：

```
-> POST no-stream model=GLM-5.3-DevEco → vision:Qwen3_5_397B_A17B_w8a8_single
```

覆盖默认值的环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DEVECO_VISION_MODEL` | `Qwen3_5_397B_A17B_w8a8_single` | 识图兜底模型 |
| `DEVECO_TOOL_IMPROVEMENT` | `0` | 是否随推理请求发送 `X-DevEco-Improvement-Enabled`（对齐官方客户端“未同意即 false”），设 `1` 显式开启 |
| `DEVECO_PROJECT_ID` | 自动（`cwd` 的 SHA1，40 位） | 上游 `x-deveco-project` 的值；官方 CLI 会发送 40 位项目 ID，代理默认按工作目录派生，可手工覆盖 |
| `DEVECO_TEXT_ONLY_MODELS` | 自动（按上游 `input_modalities`） | 视为纯文本的模型，逗号分隔（写 `GLM-5.3-DevEco` 或上游 id `GLM-5.3` 都可）；显式设置时以此为准，模型配置不可用时回退内置 `GLM-5.3` |
| `DEVECO_MAX_CONCURRENCY` | `1` | 允许同时在跑的生成回合数，超出部分按到达顺序排队（默认串行）；元数据接口（`/status`、`/models`、`/login`、`/logout`）不参与排队 |
| `DEVECO_QUEUE_COOLDOWN_SEC` | `1` | 排队请求被放行前的冷却秒数（可小数如 `0.5`）；直接拿到空闲槽位的请求立即发出、不冷却，设 `0` 关闭 |
| `DEVECO_MAX_QUEUE` | `3` | 同时排队等待槽位的请求数上限，超出的请求立刻返回 429（`rate_limit_error`）而不是继续堆积；设 `0` 表示不排队（没有空闲槽位即 429） |
| `DEVECO_QUEUE_WAIT_MAX_SEC` | `600` | 上游高负载排队等待上限秒数；`0` 表示不等待，直接返回排队错误 |
| `DEVECO_QUEUE_RETRY_MS` | `5000` | 上游排队重试间隔毫秒（主要供测试覆盖，默认对齐官方 5 秒） |

## 会话稳定性（避免“几轮后无响应”）

DevEco 对短时间新建会话数量有限制（`UserSessionLimitExceeded`）。代理默认只用**第一条用户消息**作为会话 key（Chat-Id），因此 Claude Code 的 system 提示词即使每轮变化（日期、目录等动态内容），对话仍复用同一 Chat-Id，不会触发新建会话限流。

- 客户端可显式传 `x-session-id` / `x-deveco-session` / `x-session-affinity` 头，优先级最高；
- 需要恢复“system + 首条消息”的旧语义时，设置 `DEVECO_SESSION_KEY_MODE=system-first`。

---

## 当前渠道限制

2026-12-13 实时 `modelConfig` 声明：

| 模型 | 上下文 | 最大输出 | 输入 | 思考档位 |
|---|---:|---:|---|---|
| `GLM-5.3-DevEco` | 170,000 | 32,000 | 文本 | low/high/max，默认 high |
| `DeepSeek-V4.1-Flash-1017` | 1,048,576 | 131,072 | 文本/图片/视频 | low/high/max，默认 high |
| `Qwen3_5_397B_A17B_w8a8_single`（隐藏视觉兜底） | 32,768 | 8,192 | 文本/图片 | — |

- 代理会把 `max_tokens` 压到各模型声明的输出上限，并通过 `GET /v2/models` 暴露这些数值。
- GLM-5.1 已于 2026-12-13 从 `modelConfig` 移除；旧 id 仍保留映射，但上游不再提供服务，因此不再出现在模型列表里。
- 2026-09-17 的 needle-in-haystack 数据（GLM-5.1/5.3）属于历史记录；当前 GLM-5.3 以声明的 170K 为准，DeepSeek 以声明的 1,048,576 为准。

---

## Claude Code 集成

代理同时支持 **Anthropic Messages API**（`POST /anthropic/v1/messages`），自动将请求转换为 OpenAI Chat Completions 格式。这让 [Claude Code](https://docs.anthropic.com/en/docs/claude-code) 可以直接使用 DevEco 模型。

启动 Claude Code 前设置以下环境变量：

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:17128/anthropic
export ANTHROPIC_API_KEY=opencode-oauth-dummy-key
export ANTHROPIC_MODEL=GLM-5.3-DevEco
```

然后正常启动 Claude Code 即可。流式传输、工具调用、thinking 块和图片内容都支持。

---

## 日志与可观测性

代理把日志打到 stdout（info）和 stderr（warn/error）—— 前台运行就在终端，后台就在你重定向的文件里。每个请求产生一对日志：

```
[2026-06-14T16:53:24.999Z] [INFO] -> POST stream model=GLM-5.3-DevEco
[2026-06-14T16:53:27.150Z] [INFO] <- 200 2151ms in=2677 out=7 model=GLM-5.3-DevEco (backend: GLM_5_3_w8a8c8-1.0.0)
```

`in=`/`out=` 是输入与输出 token 数，末尾 `backend:` 是 DevEco 实际调度的模型。token 刷新、`401` 重试、登录等会话事件也会记录。

通过环境变量控制详细程度：`DEVECO_LOG_LEVEL=debug|info|warn|error`（默认 `info`）。

> opencode 自己的日志（`~/.local/share/opencode/log/`）只能看到请求打到 `http://127.0.0.1:17128/v2`，看不到 DevEco 侧细节。代理日志才是 DevEco 真实调用链路所在。

---

## Token 存储与刷新

| 凭证 | 位置 | 说明 |
|---|---|---|
| `accessToken`（30 分钟） | 代理内存中 | 下次请求自动刷新 |
| `jwtToken`（长效刷新凭证） | `~/.config/opencode/opencode-deveco/jwt.json` | 明文 JSON，`0600`；用 `XDG_CONFIG_HOME`/`OPENCODE_CONFIG_DIR` 覆盖目录 |
| 国家/地区（非凭证） | `~/.config/deveco/country.region.xml` | 登录成功后写入，供 DevEco Studio 共用；原子写，失败只记日志 |

### token 过期 / 重启机器后需要重新登录吗？

**绝大多数情况都不需要** —— 只有当长效 `jwtToken` 本身失效（通常以天/周计）时才需要重新走浏览器登录。三种情况：

| 场景 | 需要重新登录？ | 实际发生的事 |
|---|---|---|
| `accessToken` 过期（每 30 分钟） | ❌ 不需要 | 代理用本地 jwtToken **静默刷新**，无浏览器、无操作。还有第二道保险：请求中被 DevEco 返回 `401` 时，代理会再刷新一次并重试。 |
| 重启机器 / 重启代理 | ❌ 不需要 | 代理启动时读取 `jwt.json` 并刷新恢复会话（`GET /v2/status` → `logged_in:true`），全程无头。你只需**重新启动代理进程**（`node dist/proxy.js`）；建议加入系统开机自启。 |
| jwtToken 也失效 | ⚠️ 才需要 | 当长效 jwtToken 在服务端不再有效时，刷新会失败。此时下次请求会自动触发浏览器登录，或手动执行 `curl http://127.0.0.1:17128/v2/login`。 |

代理启动时会尝试用已存的 jwtToken 恢复会话（启动即刷新）。失败则等下次请求触发浏览器登录。

---

## 限制

- **仅中国大陆站**。非 CN 的 `siteId` 会被拒绝。
- **代理必须常驻运行**，opencode 才能访问 DevEco（当前 opencode 不加载外部插件 auth）。建议做成后台服务 / 开机自启。
- **jwtToken 明文存储**（不加密）。如需加密，把 `JsonTokenStore` 换成加密实现即可，只改 `token-store.ts`。
- **同一账号只能跑一个代理实例**。共用同一份 `jwt.json` 的第二个进程刷新必定失败（DevEco 似乎会在一次刷新成功后使先前的刷新凭据失效），只能退回浏览器登录。
- **默认端口 17128**，opencode 侧无法直接配置；通过 `DEVECO_PROXY_PORT` 改并同步更新 provider 的 `baseURL`。

---

## 近期改进

Claude Code 长会话跑几轮就报错的问题，以及登录相关的修复，是近期的主要工作。每一项的来龙去脉见 `git log`。

- **独立运行，不依赖 opencode 包** —— 已移除 `@opencode-ai/plugin`，运行时依赖只剩 `undici`；插件入口改用本地结构类型（`src/plugin-types.ts`）。项目许可证已在包元数据、README、文档和海报中统一为 Apache-2.0。
- **高负载排队会自动等待** —— 首字节之前收到 DevEco 的 `high demand` / `position N of the queue`（或中文“排队”）提示时，代理保持客户端请求不结束，每 5 秒用同一 `Session-Id` / `Chat-Id` / `x-deveco-task` 重试上游请求，期间不调用 `exitSessionQueue`。流式等待期间向客户端写 `: queue-waiting` 注释保活。超过 `DEVECO_QUEUE_WAIT_MAX_SEC`（默认 600；0 关闭等待）后返回 `rate_limit_error`：流式头未发出时是 HTTP 429 + `Retry-After`，头已发出则是 SSE 错误事件。流中段才出现的排队提示会被归一化为可重试的 `rate_limit_error`，不会静默重放已输出内容。
- **网关错误已分类** —— `InvalidModel` 归一化为 `model_not_found`（`invalid_request_error`），`QueueCapacityExceeded` 归一化为 `rate_limit_exceeded`（`rate_limit_error`），`CreditExhausted` / `insufficient_credit` 统一为 `insufficient_credit`。OpenAI 与 Anthropic、流式与非流式都适用；保留网关原文，不把原始 JSON 或堆栈当作错误消息。
- **模型目录刷新更可靠** —— 刷新失败时保留上一次成功获取的目录，而不是退回静态兜底；并发调用共享同一次刷新请求；失败后冷却 30 秒再重试，避免反复冲击网关。插件路径的后台刷新失败现在会记录日志，不再静默吞掉。
- **会话 ID 会归一化** —— ZCode 在 `x-session-id` 里发 36 位带连字符 UUID，而上游要求 `Session-Id` 不超过 32 位；代理现在把 UUID 压成 32 位（更长的 ID 做稳定哈希），ZCode 和 opencode 都能正常用。
- **模型目录已跟进当前渠道** —— GLM-5.1 已于 2026-12-13 从 DevEco 的 `modelConfig` 移除。静态兜底现在列出 `GLM-5.3-DevEco` 和 `DeepSeek-V4.1-Flash-1017`（1,048,576 上下文 / 131,072 输出），`small_model` 默认改为 `GLM-5.3`。旧 GLM-5.1 id 仍保留兼容映射，但不再对外展示。
- **模型对外使用 DevEco 专用名** —— 模型列表和注入的目录统一用 `GLM-5.3-DevEco`，明确这是华为部署的版本而不是智谱公版；DeepSeek 保持 wire id `DeepSeek-V4.1-Flash-1017`。旧的裸 GLM id 仍作为兼容别名接受，转发时仍用上游 id。
- **渠道限制可见且会被执行** —— `/v2/models` 为 `GLM-5.3-DevEco` 返回 `context_length: 170000` / `max_output_tokens: 32000`，为 `DeepSeek-V4.1-Flash-1017` 返回 `1048576` / `131072`；超过各模型输出上限的 `max_tokens` 会被压到对应值，上游明确的长度错误会附上该模型的上限提示。GLM 的 403 `ModelServiceError` 保持原样——它既可能是长度也可能是过载，不能强行归因。
- **上下文溢出会自动触发压缩** —— DevEco 的流式回合用 HTTP 200 + SSE `event: error`（`type: OverLimitRequestBody`、code `400`）表示上下文已满，非流式则是同形的 HTTP 400。代理会把两种形态都改写成标准的 `context_length_exceeded` / `invalid_request_error`（只有本地化文案时补一句客户端认识的英文），opencode / ZCode 因此能自动 compact，而不是只看到一个未知错误；Anthropic 路径会发出对应的 `invalid_request_error` 事件。
- **网关请求头对齐上游契约** —— 推理和 `exitSessionQueue` 现在都带 `x-deveco-session` / `x-deveco-task` / `x-deveco-client`，两边共用同一个每轮 task id；`x-deveco-project` / `x-deveco-parent-session` 有则透传。旧的 `Chat-Id` / `Session-Id` 继续保留兼容。
- **视觉兜底模型换代** —— 旧的 `Qwen3_VL_235B_A22B_Instruct` 现在对图片请求返回 400 内容校验错误；兜底已改为 `Qwen3_5_397B_A17B_w8a8_single`，并用真实图片请求验证通过。
- **请求头对齐官方 CLI** —— `User-Agent` 改为 `deveco/<版本>`，`x-deveco-project` 默认生成 40 位项目 ID（可用 `DEVECO_PROJECT_ID` 覆盖），`Session-Id` / `x-deveco-session` 使用 `ses_` 前缀，`x-deveco-task` 使用 `msg_` 前缀，`x-deveco-agent` 默认 `build`（客户端有则透传），`lang` 从 `x-opencode-language` 归一化为 `cn`/`en`，与官方 DevEco Code CLI 的实际请求头形状一致。仍保留的差异：`x-deveco-client` 使用本项目版本，Improvement 默认 `false`（隐私选择），以及 undici 自动附加的 `accept-language` / `sec-fetch-mode`。
- **企业代理可用** —— 所有出站请求（登录、token 刷新、模型列表、推理）都会读取 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`，走 undici 的代理链路；公司网络里不用再额外配置，`NO_PROXY` 也按惯例生效。
- **Improvement 上报默认关闭** —— `X-DevEco-Improvement-Enabled` 现在默认是 `false`，只有显式 `DEVECO_TOOL_IMPROVEMENT=1` 才开启，对齐官方客户端“没同意就不上报”的语义。
- **非中国区账号在登录时就被拒** —— `nationalCode` 不是 `CN` 的账号会在登录阶段直接失败并给出可读提示，不再出现“登录成功、首个请求才 403”。
- **国家/地区文件** —— 登录成功后会写 `~/.config/deveco/country.region.xml`（原子写、Windows 共享冲突重试），供 DevEco Studio 共用；写入失败只记日志，不会把成功登录变成失败。
- **网络错误可读** —— DNS、代理、TLS、连接失败会直接说明该检查什么，而不是只抛一个 `fetch failed`。
- **静态兜底模型更新** —— 动态目录拉取失败时回退的列表现在是 `GLM-5.3-DevEco` 和 `DeepSeek-V4.1-Flash-1017`，已移除下线的 GLM-5.1。
- **上游超时改为「空闲超时」** — 只有当 DevEco **连续沉默** 120 秒才中断，取代原来那个会误杀长对话的 60 秒总时长上限。流被中断时补发真正的 Anthropic `error` 事件，不再直接截断。
- **强制指定工具可用了** — `tool_choice: {"type":"tool"}` 原本会让整个请求失败，DevEco 只接受枚举形式。
- **`max_tokens` 会被遵守** — Anthropic 路径上原本静默丢弃了这个字段。
- **Chat-Id 按对话保持稳定** —— 会话 key 锚定对话的**第一条用户消息**（不是 `messages[0]`——OpenAI 线格式里那是 system 提示词），因此即使 system 提示词每轮变化（当前时间、工作目录等易变内容）也不会每轮新建 DevEco 会话、触发上游限流。客户端可用 `x-session-id` / `x-deveco-session` / `x-session-affinity` 显式固定会话，或用 `DEVECO_SESSION_KEY_MODE=system-first` 改为按 system 区分会话（OpenAI 的 system 消息与 Anthropic 的顶层 `system` 字段都识别）。每轮结束时通过 `exitSessionQueue` 释放队列槽位。
- **`logged_in` 如实上报** —— `/v2/status` 只要凭证存在且可静默刷新就返回 `logged_in:true`，而不是只在当前 access token 未过期时（它每 30 分钟过期一次）。
- **断连即释放上游** —— 客户端断开 SSE/HTTP 连接会取消上游读取循环，不再把后端连接抽进死管道；排队等待期间就离开的客户端会被直接移出队列（不会启动上游轮次，也不再让后面的请求白付一次冷却）；优雅关停也不再被长连接卡死（5 秒宽限后强制关闭）。
- **思考不再混进正文** —— DevEco 的 GLM 模型会把"自言自语"直接写进 `content`（以 `</think>` 收尾，没有开标签），客户端会把它当成回答的一部分。代理现在请求上游把思考放到独立通道：OpenAI 端点返回 `reasoning_content`，Anthropic 端点返回标准的 `thinking` block，正文保持干净；请求里仍带 `</think>` 的历史消息也会在转发前清理，避免污染逐轮累积。思考级别不受影响：`reasoning_effort`（含 Anthropic 的 thinking budget 映射）原样透传，实测 low/high 的思考长度差异照旧生效。
- **思考档位可切换** —— 云端为每个模型声明的档位（`GLM-5.3-DevEco` 和 `DeepSeek-V4.1-Flash-1017` 都是 `low/high/max`，默认 `high`）会作为 opencode 的模型变体暴露（`Ctrl+T` 切换），云端默认值随每个请求下发。客户端发来的档位若不在声明列表里，会按官方强度序就近落到声明档位：实测 `GLM-5.3-DevEco` 的 `medium` 原本静默落到**最重档**（思考 352 字符，high 只有 103），现在正确落在 high。完全无法识别的值（未知词汇、非字符串、空值）会被直接丢弃，交给上游默认值，不再透传给校验器；云端未声明档位的模型（隐藏的视觉兜底模型）保留标准 OpenAI 档位，`none`/`off` 仍映射为关闭思考的请求。
- **模型列表自动进 opencode** —— 成功拉取的云端目录会落盘（`<config>/opencode-deveco/models.json`，0600、原子写），config hook 启动时注入，模型选择器因此直接列出云端全部模型及其上下文长度、档位与模态；已写在 `opencode.json` 里的模型定义会与之合并（你的字段优先，云端元数据补齐），不再需要手写模型名。`small_model` 也跟随云端声明（当前为 `GLM-5.3-DevEco`）。
- **识图判定跟随上游配置** —— 哪些模型需要识图转发，由上游 `modelConfig` 的 `input_modalities` 决定（随模型列表缓存 1 小时），上游新增或调整模型能力时无需改代码；模型配置不可用时回退内置列表。
- **区域与身份门禁（对齐官方客户端）** —— 欧洲时区（含官方列表里的俄罗斯/中亚特例）的推理请求直接返回 `451` 与官方文案；非中国区账号返回 `403`；未实名账号在推理前得到"完成华为实名认证后 30 秒重试"的提示，而已实名账号零开销（不会产生额外查询）。
- **刷新/登出竞态护栏** —— 登出或取消登录会作废在途的登录交换，token 不会在登出后被写回；刷新完成后会复核 jwtToken 是否已变，避免被在途刷新"复活"会话。
- **生成回合串行执行** —— `DEVECO_MAX_CONCURRENCY`（默认 `1`）限制同时在跑的上游生成回合数，突发请求按到达顺序排队，而不是去撞 DevEco 的按账号限流。
- **排队请求有冷却** —— `DEVECO_QUEUE_COOLDOWN_SEC`（默认 `1`，可小数如 `0.5`；设 `0` 关闭）会在放行一个排队请求前暂停相应秒数，避免相邻回合连击后端。直接拿到空闲槽位的请求立即发出，且正在冷却的槽位保留给该排队者，后来者无法插队。
- **队列有长度上限** —— 最多 `DEVECO_MAX_QUEUE`（默认 `3`）个请求在等待槽位，再多就直接回 429（`rate_limit_error`），不会在长回合后面堆成看不到头的积压；设 `0` 表示不排队，没有空闲槽位即 429。被拒的请求不占槽位，也不影响队列里已有的请求。
- **回合交接干净** —— 一轮结束后，只有等 DevEco 确认服务端队列槽位已释放（`exitSessionQueue`）才把槽位交给下一个排队回合，等待上限 3 秒，防止释放调用卡死拖住整个队列。元数据接口（`/v2/status`、`/v2/models`、`/v2/login`、`/v2/logout`）完全不排队：它们是读取，不是生成。
- **请求体限 128 MB**，且 `/chat/completions` 仅接受 POST。
- **登录不再阻塞** — `/v2/login` 立即返回重定向；未登录时发请求会快速失败并附上登录 URL，而不是一直挂着。
- **优雅关停**、**模型列表每小时刷新**、**HTTP 统一走 `fetch`**（自定义 `HttpClient` 已删除）、**lint 与测试**，以及所有端点的 `/v2` 前缀均可省略。

---

## 故障排查

- **`opencode run ... -m deveco/GLM-5.3-DevEco` 报连接被拒** → 代理没在跑。启动它（`node dist/proxy.js`）。
- **第一次请求弹了浏览器并返回 `401`** → 未登录时的正常表现：代理在后台发起登录，而不是让你干等。完成华为登录后重试即可；之后 30 分钟内都是无头的。
- **过一阵返回 `401`** → access token 过期且刷新失败（jwtToken 在服务端已失效）。再访问一次 `/v2/login`。
- **长回复中途报 `Upstream stream ended early`** → DevEco 在生成过程中沉默超过 120 秒。重试即可；若反复出现，多半是对话已超出模型上下文，需要压缩历史。
- **`opencode models` 没有 deveco 模型** → 检查 `opencode.json` 里有没有 `provider.deveco` 条目（这是配置驱动，不是插件驱动）。
- **非流式请求超时** → DevEco 的 `/no-stream` 接口可能较慢；请求体显式加 `"stream": true` 切回流式。代理默认以非流式转发 OpenAI 请求（仅显式 `stream: true` 才启用 SSE）；opencode 恒发 `stream: true`，不受影响。

---

## 项目结构

| 文件 | 作用 |
|---|---|
| [`src/proxy.ts`](./src/proxy.ts) | 本地代理服务（真正的 auth + 转发路径） |
| [`src/plugin.ts`](./src/plugin.ts) | opencode 插件（代理生命周期 + 前向兼容 auth hook） |
| [`src/plugin-types.ts`](./src/plugin-types.ts) | 本地插件结构类型（不依赖 opencode 包） |
| [`src/anthropic-transform.ts`](./src/anthropic-transform.ts) | Anthropic Messages ↔ OpenAI Chat 协议转换 |
| [`src/auth-login.ts`](./src/auth-login.ts) | `LocalAuthServer` + `LoginService`（华为 OAuth 流程） |
| [`src/token-store.ts`](./src/token-store.ts) | jwtToken 的 JSON 持久化 |
| [`src/models.ts`](./src/models.ts) | 动态模型列表拉取 + 静态回退（1 小时缓存 TTL） |
| [`src/config.ts`](./src/config.ts) | 常量、默认值、端点 |

[`DevEco-OpenCode-Plugin-Plan.md`](./DevEco-OpenCode-Plugin-Plan.md) 是最初的设计文档（写在转代理方案之前）。

---

## 相关链接

- [opencode 官网](https://opencode.ai)
- [deveco-code（上游 fork）](https://github.com/anomalyco/opencode)

---

## 许可证

Apache-2.0，详见 [LICENSE](./LICENSE)。
