# Hermes Android 接入 DeepSeek Harness

在手机上继续 DeepSeek Harness（DSH）的工作。通过原版 Hermes Android 客户端连接正在运行的 DSH Web Host，随时查看历史会话、继续对话、跟进执行进度、处理工具审批和回答 Agent 的问题。

插件使用 DSH 原有的 Agent、会话存储、模型配置和工作区。手机与 Web 共享同一份会话和执行队列。

## 功能

| 能力 | 支持内容 |
| --- | --- |
| 双端续聊 | 打开 Web 已有会话、新建对话、发送和取消请求，共享历史与运行状态 |
| 会话归档 | 在 App 或 DSH Web 归档和恢复会话。已归档会话保留历史，可在 App 的 Archived 中打开 |
| 会话分支 | 从 App 中的一条已保存回复创建 DSH 会话，继承截至该回复的历史并独立续聊 |
| 实时输出 | 助手流式文字、模型思考内容、工具执行事件和当前任务列表（Execution） |
| 历史与重连 | 最近消息窗口、按需加载旧历史、重连快照和有界事件补发 |
| 审批与交互 | 工具单次允许或拒绝、单选、多选、自定义答案、计划审阅 |
| 工作区 | 浏览 DSH Workspace、查看项目会话、创建或重命名项目、选择工作目录 |
| 模型与 Provider | 会话模型及推理强度、Profile 默认模型、已配置 Provider 的 API Key 管理 |
| DSH 命令与 Skills | 原生命令、技能补全，以及在 App 中查看、新建、编辑、批量启停用户技能 |
| DSH 插件 | 在 App 中查看所选 Profile 的插件，并按设备授权安装、启停和卸载 bundle |
| Routines | 查看 DSH 定时任务、状态、执行计划和详情 |
| 多 Profile | 通过同一手机入口访问多个 DSH Host，为不同设备配置 Profile、工作区和操作权限 |

## 界面截图

以下截图使用演示数据。

| 会话列表 | 会话详情 | 工具审批 |
| --- | --- | --- |
| <img src="plugin/assets/screenshots/01-session-list.png" width="220" alt="会话列表"> | <img src="plugin/assets/screenshots/02-session-detail.png" width="220" alt="会话详情"> | <img src="plugin/assets/screenshots/03-approval.png" width="220" alt="工具审批"> |
| 工具调用详情 | 任务列表（Execution） | Providers |
| <img src="plugin/assets/screenshots/04-tool-call.png" width="220" alt="工具调用详情"> | <img src="plugin/assets/screenshots/05-execution-tasks.png" width="220" alt="任务列表"> | <img src="plugin/assets/screenshots/06-providers.png" width="220" alt="Providers"> |
| 模型列表 |  |  |
| <img src="plugin/assets/screenshots/07-models.png" width="220" alt="模型列表"> |  |  |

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
- **Tool calls**：在 **Session Settings → Show in this chat** 开启，在实时对话和历史中点击工具卡查看参数及文本输出。完成轮次折叠时，先展开该轮。
- **Execution**：查看 DSH 当前任务清单与工具执行信息，断开重连时恢复任务状态。
- **模型设置**：聊天中的模型选择仅影响该会话；**Settings → Agents → Model** 单独管理 Profile 默认模型。
- **斜杠命令**：输入 `/` 查看当前会话可用的 DSH 原生命令与 Skills，选择或补全参数。
- **技能管理**。在 **Settings → Agents → Skills** 中查看 Agent 所连 Host 的技能。给可信设备显式设置 `skillManagement: true` 后，可在 App 中新建、编辑及批量启停 `$DSH_HOME/skills`（默认 `~/.dsh/skills`）下的用户技能。开关控制 DSH 的 `disable-model-invocation`，手动 `/skill-name` 由 `user-invocable` 控制。`dsh-skill-sets` 的现有分组技能可按组筛选和编辑。内置和共享技能可查看，工作区技能随会话提供。Skill Hub 显示空目录。多 Host 部署中，设备和远端 relay 凭据都需要技能写入权限。
- **插件管理**。在 **Settings → Agents → 选择 Agent → Plugins** 查看该 DSH Profile 已安装或已启用的 bundle。给可信设备设置 `pluginManagement: true` 后，可启停可管理的 bundle、卸载 Profile 拥有的插件，以及通过 npm 包名或 GitHub 仓库安装 DSH bundle。内置核心 bundle 和 Hermes 适配器由 DSH 管理。更新、强制重装与需要批准构建脚本的安装在 DSH Web 的插件页操作。多 Host 部署中，设备和远端 relay 凭据都需要插件写入权限。
- **会话分支**。等待当前轮次结束后，在目标回复下选择 **Branch in new chat**，确认后即可在新会话中续聊。适配器使用 DSH 原生分支，沿用 DSH 的工作区归属规则。设备需要 `approvals` 权限。超出 App 完整历史加载上限时，分支操作会提示错误。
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

测试覆盖协议适配、会话同步、历史分页、工作区授权、审批、模型与 Provider 管理、Skills 读写、插件管理与设备权限，以及多 Host 路由与重连。

## 许可证

本项目采用 [MITNC-1.0（MIT + NO CLAUDE）](LICENSE) 许可证，详见 [LICENSE](LICENSE)。除 Anthropic 及其关联方外，其余用户可按 MIT 式条款自由使用、修改和分发。

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)
