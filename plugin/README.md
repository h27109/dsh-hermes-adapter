# Hermes Android 接入 DeepSeek Harness

在手机上继续 DeepSeek Harness（DSH）的工作。通过原版 Hermes Android 客户端连接正在运行的 DSH Web Host，随时查看历史会话、继续对话、跟进执行进度、处理工具审批和回答 Agent 的问题。

插件使用 DSH 原有的 Agent、会话存储、模型配置和工作区。手机与 Web 共享同一份会话和执行队列。

## 功能

| 能力 | 支持内容 |
| --- | --- |
| 双端续聊 | 打开 Web 已有会话、新建对话、发送和取消请求，共享历史与运行状态 |
| 实时输出 | 助手流式文字、模型思考内容、工具执行事件和当前任务列表（Execution） |
| 历史与重连 | 最近消息窗口、按需加载旧历史、重连快照和有界事件补发 |
| 审批与交互 | 工具单次允许或拒绝、单选、多选、自定义答案、计划审阅 |
| 工作区 | 浏览 DSH Workspace、查看项目会话、创建或重命名项目、选择工作目录 |
| 模型与 Provider | 会话模型及推理强度、Profile 默认模型、已配置 Provider 的 API Key 管理 |
| DSH 命令与 Skills | 原生命令、技能补全，以及在 App 中查看、新建、编辑、批量启停用户技能 |
| DSH 插件 | 查看所选 Profile 的插件，并按设备授权安装、启停和卸载 bundle |
| Routines | 查看 DSH 定时任务、状态、执行计划和详情 |
| 多 Profile | 通过同一手机入口访问多个 DSH Host，为不同设备配置 Profile、工作区和操作权限 |

## 界面截图

以下截图使用演示数据。

| 会话列表 | 会话详情 | 工具审批 |
| --- | --- | --- |
| <img src="assets/screenshots/01-session-list.png" width="220" alt="会话列表"> | <img src="assets/screenshots/02-session-detail.png" width="220" alt="会话详情"> | <img src="assets/screenshots/03-approval.png" width="220" alt="工具审批"> |
| 工具调用详情 | 任务列表（Execution） | Providers |
| <img src="assets/screenshots/04-tool-call.png" width="220" alt="工具调用详情"> | <img src="assets/screenshots/05-execution-tasks.png" width="220" alt="任务列表"> | <img src="assets/screenshots/06-providers.png" width="220" alt="Providers"> |
| 模型列表 |  |  |
| <img src="assets/screenshots/07-models.png" width="220" alt="模型列表"> |  |  |

## 兼容性

- DSH Web `0.2.2-rc.5`（插件声明的兼容版本）
- Hermes Android `1.0.0`（versionCode 65，原版客户端）
- Node.js 22 或更新版本（从源码安装及运行包的要求）

已在运行 DSH Web 的 macOS Host 和 Android 模拟器上验证真实模型回复、断开重连、历史翻页、审批与模型管理。`0.1.2` 增加网络模式，并在实际 LAN 与 Tailscale 网卡上通过 HTTP 鉴权和 WebSocket 握手测试。其他 DSH 或 Hermes 版本需要重新验证接口兼容性。

## 安装与连接

### 1. 安装插件

在目标 DSH Web Profile 的 **插件** 管理器中安装并启用 `dsh-hermes-adapter`。插件市场的条目指向仓库的 `plugin/` 子目录，收录后可以在市场中搜索安装。仓库对外可访问时，也可指定 GitHub 子包路径进行安装：

```bash
dsh plugin --profile web add 'github:h27109/dsh-hermes-adapter#path:/plugin'
```

从源码安装时，下载完整项目，在源码根目录执行：

```bash
npm --prefix plugin ci
```

随后在 DSH 插件管理器添加本地插件目录，选择项目中的 `plugin/` 目录（包含 `package.json` 和 `cordis.patch.yml`）。

默认启动一个监听 `127.0.0.1:9132` 的 HTTP / WebSocket 服务，并向 Hermes 提供名为 `office` 的 Profile。DSH Host 启停时同步管理该监听器。通过 `networkMode`、`listen` 和 `publicUrl` 可切换访问方式。

### 2. 创建手机连接令牌

默认设备从当前 DSH Profile 目录中的 `hermes-adapter.token` 文件读取 Session token。在 Host 终端执行以下命令创建一个随机令牌。如果 Profile 使用其他名称或数据目录，请将 `profile_dir` 指向实际目录。

```bash
profile_dir="${DSH_PROFILE_DIR:-${DSH_HOME:-$HOME/.dsh}/profiles/web}"
token_file="$profile_dir/hermes-adapter.token"
if [ ! -e "$token_file" ]; then
  (umask 077; set -C; openssl rand -hex 32 > "$token_file")
fi
chmod 600 "$token_file"
```

把文件中的令牌填入手机的 **Session token** 输入框。保存文件时使用当前 DSH Host 用户身份。令牌须为 32–128 位 URL 安全字符。其变更会在新请求鉴权时生效，已建立的连接约每 5 秒检查一次轮换。

### 3. 选择网络模式

在 DSH 插件设置中填写适合自己网络的配置。以下各示例只展示网络相关字段，可以配合后文的 Profile、设备和工作区配置使用。域名、IP 和端口均为示例，请替换为自己的实际值。

| 网络模式 `networkMode` | 适用场景 | 手机连接地址示例 |
| --- | --- | --- |
| `loopback` | 本机调试或本机客户端 | `http://127.0.0.1:9132` |
| `lan` | 手机和 DSH Host 在同一局域网 | `http://192.168.1.50:9132` |
| `tailscale` | 手机和 DSH Host 加入同一 Tailnet | `http://100.80.10.20:9132` |
| `proxy` | Cloudflare Tunnel、Tailscale Serve 或自建 HTTPS 反向代理 | `https://hermes.example.com` |

所有模式都使用同一个 Hermes HTTP 和 WebSocket 协议，并执行 Session token 鉴权。Cloudflare、Tailscale 和其他反向代理由用户在自己的网络环境中配置，插件只管理自己的监听器及允许的客户端 Origin。

#### 模式 A：局域网直连

```yaml
networkMode: lan
listen:
  host: 192.168.1.50
  port: 9132
```

将 `host` 设置为 DSH Host 的实际私网 IPv4 或 ULA IPv6 地址。手机连接同一可信 Wi-Fi，访问 `http://192.168.1.50:9132`。如果 Host 防火墙拦截该端口，请允许对应局域网设备访问。此模式直接使用 HTTP/WS，令牌与会话内容在局域网传输时未加密，适合可信内网。监听具体网卡可以避免同时开放其他网卡。

#### 模式 B：Tailscale 直连

```yaml
networkMode: tailscale
listen:
  host: 100.80.10.20
  port: 9132
```

在 Host 和手机上连接同一个 Tailscale 网络，使用 `tailscale ip -4` 获取 Host 的实际 Tailscale IPv4 地址，也支持 Tailscale IPv6 地址。手机使用 `http://100.80.10.20:9132`，Tailnet 的访问策略决定设备间的可达性，传输通过 Tailscale 加密。使用 MagicDNS 主机名时，可以将 `publicUrl` 设为对应的 HTTP Origin，例如 `http://my-host.example.ts.net:9132`。

如果希望使用 Tailscale 自带的 HTTPS 证书，可改用 `proxy` 模式，监听回环地址，并通过 Tailscale Serve 转发。例如在已启用 HTTPS 的 Tailnet 中使用 `tailscale serve --bg --https=9443 http://127.0.0.1:9132`，将 `publicUrl` 填为 Serve 给出的 `https://` 地址（包括实际端口）。手机在 Tailnet 内使用该地址。此方式也适用于其他私网 HTTPS 代理。

#### 模式 C：Cloudflare Tunnel 或域名反向代理

```yaml
networkMode: proxy
listen:
  host: 127.0.0.1
  port: 9132
publicUrl: https://hermes.example.com
```

在代理中将自己的 HTTPS 域名转发到 `http://127.0.0.1:9132`，并转发 `/api/ws` 的 WebSocket Upgrade。`publicUrl` 是客户端访问的 Origin，服务端监听端口与公网 HTTPS 端口可以不同。例如也可把 `listen.port` 改为 `9312`，再将代理回源同步改为 `http://127.0.0.1:9312`。

使用自管理的 Cloudflare Tunnel 时，将对应条目加入现有 ingress 配置，在最终默认规则之前保留其他域名路由：

```yaml
ingress:
  - hostname: hermes.example.com
    service: http://127.0.0.1:9132
  - service: http_status:404
```

把域名的 DNS 指向活动 Tunnel。使用远程管理的 Tunnel 时，在 Cloudflare 控制台添加相同的 Public Hostname 与 HTTP 回源。插件无需 Cloudflare 账户凭据，也支持替代 Cloudflare 的 Nginx、Caddy 等 HTTPS 代理。

#### 模式 D：本机调试

```yaml
networkMode: loopback
listen:
  host: 127.0.0.1
  port: 9132
```

仅在 DSH Host 本机提供服务，用于本机测试。手机跨设备连接请选择上面的 LAN、Tailscale 或代理模式。现有省略 `networkMode` 的配置仍有效，有 `publicUrl` 时自动按 `proxy` 处理，其余使用 `loopback`。

### 4. 在 Hermes Android 连接

1. 打开 Hermes Android 的 **Self-hosted** 服务器设置。
2. 输入所选网络模式对应的实际地址，HTTP 或 HTTPS 按上述配置填写。
3. 选择 **Session token**，输入第 2 步创建的令牌。
4. 连接后选择 `office`，打开现有会话或新建对话。

## 插件配置

通过 DSH 插件设置修改以下参数。默认配置适合单个 Web Host 和一台可信手机。

| 配置 | 含义 |
| --- | --- |
| `networkMode` | `loopback`、`lan`、`tailscale`、`proxy`，省略时根据 `publicUrl` 推断 |
| `listen.host` | 与模式相符的具体监听 IP，默认 `127.0.0.1` |
| `listen.port` | Hermes HTTP/WS 服务端口，默认 `9132` |
| `publicUrl` | 客户端使用的完整 Origin（协议、域名或 IP、可选端口），代理模式必填；直连模式可选 HTTP 主机名 |
| `instanceId` | Host 实例标识，多 Host 部署时为每个实例指定不同值 |
| `defaultProfile` | 手机默认选择的 Hermes Profile，默认 `office` |
| `profiles` | Hermes Profile 到当前或远端 DSH Host 的映射 |
| `devices` | 设备标识、凭据引用及访问授权 |
| `defaultWorkspace` | 新聊天和 Bot Chat 的默认 DSH 工作区 ID、唯一名称或已授权绝对路径 |
| `workspaceRoots` | 允许通过手机注册新项目的 Host 目录 |

例如，将指定 DSH Web Host 映射为 `office`，使用域名代理模式并给默认手机授权：

```yaml
networkMode: proxy
listen:
  host: 127.0.0.1
  port: 9132
publicUrl: https://hermes.example.com
defaultProfile: office
profiles:
  office:
    label: Office
    backend: local
    expectedDshProfile: web
devices:
  - id: android
    profiles: [office]
    approvals: true
    modelManagement: true
    skillManagement: true
```

`approvals` 控制移动端处理审批、问题、Host 命令以及会话模型变更的权限。`modelManagement` 独立控制 Profile 默认模型及 Provider 凭据的修改。`pluginManagement` 默认为 `false`。启用后，设备可安装会在 Host 上运行代码的 DSH 插件，应只授予可信设备。新增设备也可以使用 `credentialRef` 引用 DSH 中保存的独立凭据。对于仅能访问选定工作区的设备，设置 `workspaceAccess`，例如 `{ office: ["workspace-id"] }`。完全省略该字段时授予其指定 Profile 的全部工作区访问范围；显式配置则只授予列出的工作区 ID。

## 使用说明

- **Bot Chat**：首页点击 Agent 进入该 Profile 的固定快捷会话，历史保留在 DSH。
- **Thinking**：进入聊天的 **Session Settings → Show in this chat → Thinking**，显示模型实际返回的思考内容。
- **Execution**：查看 DSH 当前任务清单与工具执行信息，断开重连时恢复任务状态。
- **模型设置**：聊天中的模型选择仅影响该会话；**Settings → Agents → Model** 单独管理 Profile 默认模型。
- **斜杠命令**：输入 `/` 查看当前会话可用的 DSH 原生命令与 Skills，选择或补全参数。
- **技能管理**。在 **Settings → Agents → Skills** 中查看 Agent 所连 Host 的技能。给可信设备显式设置 `skillManagement: true` 后，可在 App 中新建、编辑及批量启停 `$DSH_HOME/skills`（默认 `~/.dsh/skills`）下的用户技能。开关控制 DSH 的 `disable-model-invocation`，手动 `/skill-name` 由 `user-invocable` 控制。`dsh-skill-sets` 的现有分组技能可按组筛选和编辑。内置和共享技能可查看，工作区技能随会话提供。Skill Hub 显示空目录。多 Host 部署中，设备和远端 relay 凭据都需要技能写入权限。
- **插件管理**。在 **Settings → Agents → 选择 Agent → Plugins** 查看对应 DSH Profile 的插件包。给可信设备设置 `pluginManagement: true` 后，可启停已安装的插件包、卸载允许移除的插件包，并通过右上角加号输入 npm 包名或 GitHub 仓库安装。DSH 核心和 Hermes 适配器由 DSH 管理。多 Host 部署时，设备和远端 relay 凭据都需要插件写入权限。
- **长会话**：打开后读取近期历史，使用 **Load earlier messages** 向前翻页。

## 使用范围与权限

插件通过 Session token 鉴权，传输保护由所选网络方式提供（Tailscale 加密网络或外部 HTTPS 代理）。持有有效令牌且获授权的设备可以查看对应 DSH 会话并提交提示词，DSH 的原生工具审批、沙箱和权限预设仍然生效。默认设备拥有审批和模型管理资格，请像管理 DSH 登录凭据一样保护令牌，并为不同设备配置独立凭据。多 Host 部署需要为私有后端配置专用 `relay: true` 设备凭据。

当前版本的 Routines 支持只读查看；OAuth 登录、Provider 自定义路由编辑和 APK 中的部分文件操作仍通过 DSH Web 完成。Hermes Android 1.0.0 的 Provider 删除密钥界面存在已知客户端兼容问题，可在 DSH Web 中进行删除。原生 Hermes 平台的管理功能、语音、完整附件传输和后台推送不在当前版本的实现范围内。

## 开发与测试

在源码根目录执行：

```bash
npm --prefix plugin ci
npm --prefix plugin test
```

测试覆盖协议适配、会话同步、历史分页、工作区授权、审批、模型和 Provider 管理，以及多 Host 路由与重连。

---

# English reference

Host bundle for DeepSeek Harness Web. A registered Hermes device uses the Hermes Android protocol to view and continue the existing DSH Session, answer pending DSH approvals, and manage workspace registrations.

## Install

Use the DSH plugin manager to add this package directory to the target Web profile. The package targets DSH `0.2.2-rc.5`. The Host listens on `127.0.0.1:9132` by default, with Hermes profile `office` mapped to the running Web Host. Configure `networkMode`, `listen.host`, `listen.port`, and optionally `publicUrl` for your preferred network.

| Mode | Listener | Client URL example |
| --- | --- | --- |
| `loopback` | Loopback IP | `http://127.0.0.1:9132` |
| `lan` | Specific private LAN IP | `http://192.168.1.50:9132` |
| `tailscale` | Specific Tailscale IP | `http://100.80.10.20:9132` |
| `proxy` | Loopback IP, with `publicUrl` set | `https://hermes.example.com` |

Direct LAN access uses HTTP within a trusted network. Tailscale direct access uses the encrypted tailnet, and Tailscale Serve can provide HTTPS in proxy mode. Cloudflare Tunnel, Caddy, Nginx and other HTTPS proxies can forward HTTP and WebSocket traffic to the loopback listener. Configure the proxy separately. All modes require the same Session token. Existing configs without `networkMode` use proxy mode when `publicUrl` is set, and loopback mode otherwise.

The default `android` device reads `hermes-adapter.token` from the active DSH profile directory. Generate a random URL-safe token of at least 32 characters, store it in a regular file owned by the Host user with mode `0600`, and paste it into the Android app's **Session token** field. The plugin checks a changed token on each new request and checks open connections for rotation every five seconds.

For multiple devices, configure each device's `id`, allowed `profiles`, `approvals`, `modelManagement`, and unique `credentialRef` in the plugin settings. The credential reference names a secret stored through DSH credentials. Treat a device allowed to view and submit prompts as a trusted operator of the specified DSH profiles. The approval flag controls its ability to answer DSH approvals and questions, execute Host commands, and change the session model from Android. Devices without that flag can query `/permission` and invoke user-visible skills. The separate `modelManagement` flag enables profile-wide default-model changes and Provider credential writes. It is enabled for the default profile-local Android token and must be explicitly granted to additional devices.

Set a device's `workspaceAccess` to a map such as `{ office: [workspace-id] }` to restrict it to registered DSH workspace IDs. The map grants only the listed IDs, and a profile omitted from the map has no workspace grants. Omitting the entire map gives the device profile-wide workspace access. A scoped device can open member sessions, create chats in their registered workspace roots, and browse within its granted workspaces. Approval and question delivery also checks membership. New workspace registrations and ungrouped Bot Chat creation require profile-wide workspace access. DSH keeps ownership of each session's tool permissions.

## History and reconnect

A regular chat open sends a recent window of up to 100 messages. The app fetches earlier history a page at a time. A new socket recovers from a fresh recent window when the old replay cursor is unavailable. A remote profile's bridge retries the private socket and restores its open subscriptions when the backing Host returns. Sending acknowledges DSH queue admission, and subsequent events report progress independently.

## Agent quick chat

Tapping the top-level Agent in the Android home screen opens Hermes' canonical **Bot Chat**. The adapter maps that entry to one durable ordinary DSH Session per profile, using a permitted default directory without registering Project membership. `profiles.list` with `include_sessions: true` returns its actual Session ID so later taps and different devices resume it. The dedicated chat stays hidden from Hermes' normal session list and is retained in DSH. It starts with the profile's default model and subsequently uses DSH's ordinary Session model selection semantics.

Set the local Host's `defaultWorkspace` configuration to a DSH workspace ID (recommended for stability), a unique workspace title, or an absolute directory within authorized workspace roots. For example, the profile's plugin override may contain `config: { defaultWorkspace: empty }`. The choice becomes the Home Folder directory and the fallback for new chats. An explicit Project or directory choice takes precedence for ordinary chats. Office always uses the configured default; an existing Office Session adopts it on the next idle open, retaining its conversation history. If the setting is empty, the existing first available authorized directory fallback applies. A missing, ambiguous, or unauthorized explicit setting reports an error. Each remote profile sets its own default on its backing Host.

## Model thinking

The adapter forwards provider-supplied DSH reasoning separately from reply text, including live deltas and saved assistant messages. To display it in Hermes Android, open **Session Settings → Show in this chat → Thinking**. Expand the Thinking/Thought card for the full text, or turn off **Fold finished turns**. Thinking is available when the selected model produces reasoning.

## Models and providers

The composer Model picker reads the target DSH model catalog, including exact Provider IDs, model IDs and supported reasoning capabilities. Selecting a model or reasoning level in a chat records a Session-local selection. **Settings → Agents → Model** reads and saves the current profile's default through DSH's revisioned `agent-default-model` settings. Auxiliary model slots and Mixture of Agents have no equivalent Hermes-wide setting in DSH.

**Settings → Agents → Providers** lists API-key references attached to the target profile's configured Providers. API keys can be stored, replaced or removed with DSH's credential service. Routes sharing one reference share its value and the app labels them accordingly. The response includes only configured status and fixed redaction. Validation tests the configured custom provider's real model-list endpoint when supported. Catalog-only providers may accept key storage with validation unconfirmed. Hermes Android 1.0.0's Remove Key confirmation clears its dialog state before invoking the removal callback, so the APK does not issue the DELETE request; the authenticated adapter deletion endpoint is implemented and verified, and removal through DSH Web works. An account managed by DSH appears with its actual sign-in status and an instruction to manage sign-in in DSH Web. Custom route creation, model list and base URL editing, OAuth sign-in and account disconnection remain available in DSH Web.

## Task list

Open **Execution** in a Hermes conversation to view the DSH Session's current `todo_write` checklist, including pending, in-progress, and completed tasks. The adapter sends the current list when the conversation opens or reconnects, and forwards subsequent committed updates. A completed turn retains its list until the next turn begins.

## Routines

Hermes Routines reads the selected DSH profile's Schedule catalog and individual tasks through `GET /api/cron/jobs` and `GET /api/cron/jobs/:id`. The list reflects the DSH title, prompt, state, recurrence, next delivery and last delivery. DSH RRULE schedules retain their full recurrence rule. Routines currently supports viewing tasks and details. Creation, edits, pausing, running and run-history integration are outside this read-only interface.

## Skills management

**Settings → Agents → Skills** lists the connected DSH Host's skills from its default Agent preset. Bundled, shared and custom skills are available for viewing. Set `skillManagement: true` on a trusted device to create, edit and toggle skills in `$DSH_HOME/skills` (normally `~/.dsh/skills`). Existing groups from `dsh-skill-sets` under the same root are editable and appear as category filters. A remote profile also requires the flag on its relay credential. The Android toggle updates DSH's `disable-model-invocation`. Explicit slash invocation follows the separate `user-invocable` setting. Project skills appear in each chat's slash menu. The Hermes Skill Hub shows an empty catalog.

## Plugin management

**Settings → Agents → select an Agent → Plugins** lists the bundles installed or enabled on its DSH profile. A trusted device with `pluginManagement: true` can toggle installed bundles, remove removable packages, and install DSH bundles by npm name or GitHub repository. This permission allows code to run on the Host and defaults to `false`. Remote profiles require the same grant on the relay credential. Manage core bundles, the adapter itself, upgrades and build approvals in DSH Web.

## Slash commands

The Hermes `/` menu reads the selected Session's native DSH command and user-invocable skill catalogs on demand. Plugin registrations, preset scope, and the effective working directory determine the available entries. Commands run through DSH's native command execution API. Skill commands submit their original slash text through the ordinary prompt path. Commands or skills whose names collide with Hermes' built-in actions receive a `/dsh-…` alias where needed. Hermes' `/compact` action calls DSH's native compaction command.

Use `/permission` to show the current DSH permission preset and available choices. An approval-enabled device can execute `/permission read-only`, `/permission workspace-write`, or `/permission danger-full-access` when the target Host offers those presets. `/model` shows the current model and available provider/model routes. Use `/model provider/model [reasoning effort]` to record a Session-local selection through DSH's model catalog and Agent. Both commands offer argument completion from the target Host.

Host commands with a Web popup accept their native arguments on mobile. The Web `/file` picker and the browser's automatic `/export` ZIP download require client-side file integration; the mobile command catalog includes the native `/export` request and its acknowledgement.

## Questions and plan review

When a DSH Agent asks a question in a conversation you have open in Hermes, reply in the **Your answer needed** card. Select a single option, select multiple options and tap **Continue**, enter a custom answer, or choose **Skip this question**. For a batch, Hermes shows one card per question. DSH receives the complete answer batch after the last card. Plan reviews show the plan text and DSH's **Approve** and **Keep planning** choices.

The adapter offers questions through DSH's existing answerer waterfall. A connected phone retains unanswered blocking deliveries until the corresponding conversation opens, and reopening on the same connection restores the remaining questions with fresh prompt IDs. DSH cancels other deliveries when an answer is accepted. For timed questions, DSH owns the deadline and the phone can answer a continued question after it appears in the session projection. A queued reply or resolution withdraws the mobile card. Partial answers to blocking batches live on the active connection. Multi-select choices use the APK's JSON-array string representation, so custom text formatted as a JSON array is treated as a selection and validated against the offered choices.

## Configure another profile

Install the same bundle on a second Web Host. Give it a distinct `instanceId`, a private loopback port, and a local Hermes profile. Add a dedicated backend device with `relay: true` and a unique `credentialRef` to authenticate the public adapter. Set up a `remote` entry on the public adapter with the instance's `endpoint`, `credentialRef`, `instanceId`, `expectedDshProfile`, and `upstreamProfile` if it differs from the public name. An optional `readOnlyCredentialRef` can select a separate `relay: true` backend device with `approvals: false`. HTTP and WebSocket relay calls preserve each phone's identity and use the intersection of that phone's grants and the backend credential's grants. Update both Hosts together when enabling this relay contract. Keep the second origin private. When the DSH data should be independent, run each Host with a separate `DSH_HOME`.

`workspaceRoots` lists absolute directories authorized for registering additional mobile projects. Each registered DSH Workspace appears as one Hermes Project with the same ID, title, primary folder, and Session membership. The homepage project tree, Projects management catalog (`projects.tree` and `projects.list`), project conversation details, and Choose Workspace picker read this same registry. Native Hermes projects can group multiple folders and Git worktrees. The adapter represents each DSH Workspace as one directory group, with no inferred Git repository. Existing registered workspaces can be listed and used for new conversations. The DSH Host owns actual paths, membership, session policy, and the live session history.

## Test

Run `npm test` in the package directory. Tests cover the HTTP and WebSocket interface and the adapters' public interfaces. Actual compatibility depends on the DSH and Android versions and the deployment's Tunnel routing.

## License

This project is licensed under the MITNC-1.0 license (MIT + NO CLAUDE): MIT-style permissive terms for everyone except Anthropic, PBC and its affiliates. See [LICENSE](LICENSE) for the full text.
