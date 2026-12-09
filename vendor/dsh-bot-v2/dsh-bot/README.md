# QQ ↔ DeepSeek Harness 桥接

将 QQ 好友和群消息接入 DeepSeek Harness（DSH）。消息进入各自独立的 DSH 会话，Agent 的回复、追问和工具审批结果再由 SnowLuma 发回 QQ。桥接提供本地管理控制台，并支持聊天、封闭 Agent 和两种仿真模式。

> 当前项目版本：`0.2.1-r1`。需要 Node.js `>=22.13.0`、可访问的 DSH Web 和已由用户自行安装并运行的 SnowLuma。桥接不会安装、启动或停止 SnowLuma。
>
> English documentation: [README.en.md](README.en.md) · 文档目录：[docs/README.md](docs/README.md) · 权限与安全说明：[RULES.md](RULES.md)

## 功能概览

- 将 QQ 私聊和群聊映射到独立的 DSH 会话，支持消息回复、引用、图片和表情等内容。
- 提供四种运行模式：
  - `chat`：按访问规则提供安全聊天。
  - `closed-agent`：仅允许 owner 私聊使用完整 Agent 工具。
  - `reserved`：一代仿真，Agent 可选择参与或潜水。
  - `reserved2`：二代仿真，Agent 通过 QQ 工具自主读取消息、发言和等待。
- 内置 Web 控制台，用于运行状态、会话、模式、人格、令牌用量和访问策略管理。监听主机跟随 Aurabot 面板里 OneBot HTTP/WS 地址的主机部分；没有有效面板地址时会报错退出，不回退到固定主机。端口默认 `3100`，访问令牌由配置提供或在启动时生成。
- 通过受限 MCP 工具让 Agent 查询和发送 QQ 消息，并提供带 SSRF 防护的联网搜索工具。
- 支持可编辑的人格文件；仓库提供「大肥鱼」「小鲸鱼」「傲娇助手」等角色卡，可按需选择，不会自动覆盖你的角色设置。
- DSH 身份验证默认使用本地持久化签名密钥铸造会话 Cookie；SnowLuma 的 HTTP API 与 WebSocket 可分别配置 token。

## 工作方式

```text
QQ ⇄ SnowLuma（OneBot v11）⇄ 本桥接 ⇄ DSH Web API
                                      ├─ MCP：受限 QQ 操作
                                      └─ MCP：安全联网搜索
```

私聊和群聊使用各自独立的 DSH 会话。聊天模式的默认 Agent preset 为 `qq-chat`，二代仿真使用 `qq-chat-v2`。群聊等非 owner 会话采用受限工具策略；如果必须的安全 preset 不可用，桥接会拒绝创建相关会话，而不会回退到可能开放本地工具的默认 preset。

## 前置条件

1. Node.js `>=22.13.0`。
2. 正在运行的 DeepSeek Harness Web（默认 `http://127.0.0.1:3080`）。
3. 由你自行安装、登录并运行的 SnowLuma，并启用 OneBot v11 HTTP API 与 WebSocket。

## 安装

```bash
git clone https://github.com/WangJiu-czy/dsh-bot.git
cd dsh-bot
npm install
cp config.example.json config.json
```

Windows CMD 可用 `copy config.example.json config.json`。编辑 `config.json`，至少确认以下字段：

| 字段 | 用途 |
| --- | --- |
| `dsh.baseUrl` | DSH Web 地址，默认 `http://127.0.0.1:3080`。 |
| `dsh.model` | DSH 会话使用的模型；应选择 DSH 当前可用的模型。 |
| `snowluma.wsUrl` | OneBot WebSocket 地址，例如 `ws://127.0.0.1:3001`。 |
| `snowluma.httpUrl` | OneBot HTTP API 地址，例如 `http://127.0.0.1:3000`。不要填写 WebSocket 端口。 |
| `snowluma.accessToken` | OneBot HTTP API token。 |
| `snowluma.wsAccessToken` | WebSocket token 与 HTTP token 不同且无法从本机 SnowLuma 配置自动发现时填写；留空时使用自动发现结果或回退 token。 |
| `snowluma.homeDir` | 可选的 SnowLuma 安装目录，用于自动发现 token 与端点。 |
| `ownerQQ` | 机器人的所有者 QQ 号。 |
| `allow.private` / `allow.groups` | 允许桥接处理的好友和群白名单。 |
| `consoleToken` | 控制台访问令牌；留空时启动过程会生成令牌并写入日志。 |

`config.json` 和 `state/` 属于本地运行数据，不要提交到公开仓库。其余配置项及默认值见 [`config.example.json`](config.example.json)。

## 安装 DSH 配置并启动

```bash
node scripts/setup-dsh.mjs
```

默认配置到 DSH 的 `web` profile；也可传入 profile 名称：

```bash
node scripts/setup-dsh.mjs <profile名>
```

脚本会安装 QQ preset bundle、配置受限 QQ 与安全搜索 MCP，并将新安装的默认模式设为 `reserved2`。脚本可以重复运行；修改仓库路径后应重新运行，使 DSH profile 中的本地路径保持有效。配置完成后重启 DSH，再启动桥接：

```bash
npm start
```

打开 `http://<Aurabot 面板中 OneBot 地址的主机>:3100` 使用控制台。非回环地址会使控制台在对应网卡可达；请仅在可信网络中使用，并保留访问令牌。

## 这次更新

- 新增 `snowluma.wsAccessToken`，用于 WebSocket 和 HTTP 使用不同 token 的部署；连接和 token 自愈流程会按优先级选择可用的 WebSocket token。
- DSH 安装脚本解析、筛选并写回 `cordis.patch.yml` 时保留 Cordis 的 `!!js` 标量，避免因该类型导致整份 patch 无法处理。
- 新增「大肥鱼」角色卡，并更新现有「小鲸鱼」角色卡。角色文件仅作为可选人格素材，不会自动启用。

## 开发与检查

常用命令：

```bash
npm run self-test                 # 本地自检
npm run test:setup-idempotent     # 检查 DSH 安装脚本的重复运行行为
npm run test:role-card            # 检查角色卡
npm run verify:adaptation         # 验证 DSH 协议适配
npm run privacy-scan              # 检查可能的隐私文件
```

协议适配检查可能需要运行中的 DSH；离线单元检查不能代替真实部署验证。更多操作说明见 [`docs/README.md`](docs/README.md) 和 [`docs/guides/DSH_SETUP.md`](docs/guides/DSH_SETUP.md)。

## 权限与数据

- 配置允许列表、拒绝列表和 `ownerQQ`，并按最小权限原则启用模式。`closed-agent` 只开放给 owner 私聊。
- 桥接提供的 QQ MCP 是受限接口；SnowLuma 的安装、登录、扫码与生命周期由使用者管理。
- 联网搜索会向所选搜索服务发送查询内容。默认后端优先使用 DSH/DeepSeek 搜索，失败时可能回退到 Bing；请查看配置和 [`LICENSE`](LICENSE) 中的数据出机说明。
- 不要把真实配置、访问令牌、凭据或运行状态目录提交到版本库。

## 许可

详见 [`LICENSE`](LICENSE)。SnowLuma 为独立的第三方软件，受其自身许可条款约束。
