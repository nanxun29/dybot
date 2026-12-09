# 大肥鱼 Aurabot：DSH + QQ 一体化工作区

这套项目把 **Aurabot（大肥鱼）** 部署为 DeepSeek Harness（DSH）里的 QQ AI 伙伴，并可选配套 **qq-bridge**：Aurabot 负责 QQ 对话、人格、记忆、媒体与扩展模块；桥接服务负责把 SnowLuma / OneBot v11 消息接入 DSH，并提供 QQ 会话 preset、MCP 工具和管理控制台。工作区还保留若干 AstrBot 插件作为迁移参考；它们不是运行时依赖，也不需要另装 AstrBot。

> **安装可复现范围：** 本地工作区由多个独立仓库和源码目录组成，没有统一的根级 Git 仓库或发行包。Aurabot、qq-bridge 的公开 GitHub 仓库可安装其已发布内容；本地工作树含尚未推送的改动，公开仓库不会自动包含这些改动。若要求与当前工作区完全一致，维护者需先将改动提交并推送，或提供包含所有改动的归档。下方的一键任务会明确按公开仓库当前版本安装，不会将本地未发布内容冒充为已发布版本。

## 功能总览

### Aurabot：机器人主体与 DSH 插件

Aurabot 是唯一的机器人运行时，以 DSH 插件形式安装，连接用户自行运行和登录的 SnowLuma / OneBot v11 网关。

| 能力组 | 功能 |
|---|---|
| QQ 对话 | 私聊和群聊；引用回复、合并转发、拍一拍、群聊插话策略；按平台、账号和会话隔离上下文 |
| 人格与状态 | 大肥鱼人格及可编辑人格卡；心情、需求、成长、自我演化、好感与口癖控制 |
| 记忆与知识 | 长期记忆、相关性检索、人物档案、遗忘曲线；Angel Memory 本地资料库；本地梗百科 |
| 图片与语音 | 表情收藏/发送与语境识别、图片理解和生图、QQ 语音；可选本地 TTS / ASR 服务 |
| 内容与平台 | B 站浏览；可选抖音浏览及消息接入；当前内置链接解析主要覆盖 B 站和抖音 |
| QQ 空间与日常 | 日记、空间互动、主动消息；`congling` 私密日记、睡眠阶段和按聊天隔离的梦境 |
| 虚拟人生 | 按人格隔离的日程、穿搭、状态注入和长期安排；部分上游能力仍在迁移中 |
| 可扩展模块 | 面板启停内置模块；支持用户模块和本地接口脚本 |
| Android 控制（可选） | `phone-control` 模块可连接独立兼容 bridge；需另行部署并配置，不属于默认安装依赖 |

能力是否可用取决于模块开关、网关、账号权限、模型和相应的本地/外部服务。迁移中的功能和差距以 Aurabot 用户手册为准。

### qq-bridge：QQ 与 DSH 的桥接服务（可选）

独立 Node.js 服务，不是第二个机器人。它通过 SnowLuma OneBot v11 接收 QQ 事件、调用 DSH Web API，并将回复发回 QQ。可与 Aurabot 分开部署。

| 桥接组件 / 功能 | 说明 |
|---|---|
| QQ 消息桥接 | 私聊、群聊、消息收发、会话与回复管理；读取图片/表情、转发、语音等消息内容 |
| `qq-chat` / `qq-chat-v2` | 面向 QQ 对话的 DSH Agent presets；由 preset bundle 挂载 |
| `qq-agent-presets` | 两个 preset 的 DSH bundle，并包含 preset 共用的工具限制守卫 |
| `qq-mode-console` | 桥接模式配置 bundle；桥接控制台提供模式切换和状态管理 |
| `mcp-snowluma` | QQ 消息、会话、成员、表情、语音等 SnowLuma 工具 |
| `mcp-snowluma-host` | SnowLuma / Host 状态探测等工具 |
| `mcp-web-search-safe` | 受控联网搜索与网页读取 MCP 工具 |
| 管理控制台 | 默认本机 `http://127.0.0.1:3100`，查看运行状态并调整桥接模式 |

`node scripts/setup-dsh.mjs <profile>` 会把 `qq-agent-presets`、`qq-mode-console` 注册到目标 DSH profile，挂载三个 MCP server，生成 preset patch，准备依赖链接，并在 DSH CLI 可用时尝试执行 profile 安装。之后需重启 DSH 或重载 profile。

## 插件、服务与源码参考的边界

| 名称 | 类型 | 是否默认需要 | 说明 |
|---|---|---:|---|
| `dsh-aurabot` | DSH 插件 | 是 | Aurabot 本体，安装到 DSH profile |
| `qq-bridge` | Node.js 服务 | 按需 | QQ ↔ DSH 桥接；需要使用 `qq-chat` / `qq-chat-v2`、桥接 MCP 或管理控制台时安装 |
| `qq-agent-presets` | DSH bundle | 安装桥接时需要 | `setup-dsh.mjs` 管理，不单独作为机器人启动 |
| `qq-mode-console` | DSH bundle | 安装桥接时需要 | `setup-dsh.mjs` 管理；模式控制台在桥接服务中 |
| `dsh-lan-web-access` | 可选 DSH profile 补丁 | 否 | 将 DSH Web 监听设为 `0.0.0.0:49308`，仅在确有局域网访问需求时自行安装并检查网络访问控制 |
| `astrbot_plugin_congling`、`astrbot_plugin_parser`、`astrbot_plugin_virtual_life` 等 | 功能来源/迁移参考 | 否 | 仅供开发对照；Aurabot 已承接部分功能，但存在迁移差距；不要把它们作为第二个机器人安装或启动 |
| `astrbot_phone_control` | 可选兼容 bridge 源码 | 否 | 仅使用 Aurabot Android 手机控制模块时另行部署、配置 |

Aurabot 自带 Cordis patch 会声明 Aurabot 插件和 `aurabot-private`、`aurabot-private-long`、`aurabot-social` presets；运行所需的 DSH 官方插件依赖由 profile/DSH 的插件机制解析。桥接 presets 和 MCP 则由 `qq-bridge` 的安装脚本单独挂载。

## 其他 Agent 一键安装任务

将下面**整段文字复制给能操作目标机器的 Agent**。它会按公开仓库安装 Aurabot 和桥接，并由安装脚本配置桥接依赖的 DSH bundles 与 MCP。把 `<profile>` 换成目标 DSH profile（常见为 `desktop` 或 `web`）；不要把 token 粘贴进对话或命令历史。

```text
请从统一公开仓库安装大肥鱼 Aurabot + QQ 桥接，完成依赖插件配置与验证。仓库包含 Aurabot、qq-bridge 和相关安装配置：
https://github.com/WangJiu-czy/dsh-bot-v2

执行要求：
1. 先确认 DSH 已安装/运行、目标 profile 名称、Node.js >=22.13.0，以及 SnowLuma / OneBot v11 的 HTTP 和 WebSocket 地址。DSH 默认地址配置需与本机实际环境一致。
2. 克隆统一仓库并安装 Aurabot：
   git clone https://github.com/WangJiu-czy/dsh-bot-v2.git
   cd dsh-bot-v2
   dsh plugin --profile <profile> add <此仓库绝对路径>/dsh-aurabot
   Windows 桌面版可用 DSH CLI，并传入克隆目录下 dsh-aurabot 的绝对路径：
   & "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add <此仓库绝对路径>\dsh-aurabot
3. 在克隆目录的 dsh-bot/ 中运行 npm ci。复制 dsh-bot/config.example.json 为 dsh-bot/config.json，再仅在本机编辑配置：填写 DSH 地址/模型、SnowLuma HTTP 与 WS 地址及所需令牌、主人 QQ 号和允许的私聊/群聊白名单。保留秘密在本机，不要打印、上传或提交 config.json。
4. 在 dsh-bot/ 目录运行 node scripts/setup-dsh.mjs <profile>。该脚本会安装/注册 qq-agent-presets 与 qq-mode-console，挂载 mcp-snowluma、mcp-snowluma-host、mcp-web-search-safe，设置默认桥接模式并尝试安装 profile bundles。若 DSH CLI 不在 PATH，按脚本输出手动运行 dsh plugin --profile <profile> install。
5. 在 dsh-bot/ 目录启动桥接（npm start），重启/重载 DSH。确认 Aurabot 面板可打开、preset 列表有 qq-chat 与 qq-chat-v2、QQ 会话可见上述 MCP 工具、控制台能显示状态。先用测试会话验证，再开放白名单范围。
6. 不安装或启动 AstrBot，也不安装可选 LAN Web Access，除非用户明确要求。汇报安装版本、profile、桥接目录、检查结果和仍需用户填写的配置项；不要回显凭据。遇到配置冲突先备份并说明，不覆盖用户现有设置。

详细文档：
- Aurabot 使用手册：dsh-aurabot/docs/USER-MANUAL.md
- 桥接 DSH 安装说明：dsh-bot/docs/guides/DSH_SETUP.md
```

> 统一仓库的发布快照包含本次整理的 Aurabot 与 qq-bridge 工作树内容。安装时请从此仓库获取两者，避免改用仍未同步这些改动的独立仓库。

## 手动安装

### 前置条件

- DeepSeek Harness（DSH）正常运行，并确认将要使用的 profile。
- Node.js `>=22.13.0`；如桌面 DSH 自带兼容运行时，可使用该运行时。
- 已自行安装、登录并运行 SnowLuma / OneBot v11 网关；示例 HTTP API 为 `http://127.0.0.1:3000`，WebSocket 为 `ws://127.0.0.1:3001`。
- QQ 机器人账号、主人 QQ 号及需要开放的私聊/群聊范围。

### 安装 Aurabot 与 QQ ↔ DSH 桥接

克隆统一仓库后，把 Aurabot 本地目录的**绝对路径**传给 DSH CLI（CLI 会在 profile 目录运行包管理器）：

```bash
git clone https://github.com/WangJiu-czy/dsh-bot-v2.git
cd dsh-bot-v2
dsh plugin --profile <profile> add "$(pwd)/dsh-aurabot"
```

Windows 桌面版命令见上方一键安装任务。随后安装桥接依赖并准备本机配置：

```bash
cd dsh-bot
npm ci
cp config.example.json config.json
```

编辑 `config.json`，填写 DSH、SnowLuma、主人 QQ 和会话白名单等参数，然后：

```bash
node scripts/setup-dsh.mjs <profile>
npm start
```

脚本的具体写入内容、模式说明和验证方式见 [桥接安装指南](dsh-bot/docs/guides/DSH_SETUP.md)。桥接依赖的两个 DSH bundles 和三个 MCP server 由脚本关联，无需再分别下载仓库。首次部署后重启/重载 DSH。Aurabot 详细配置见 [Aurabot 用户手册](dsh-aurabot/docs/USER-MANUAL.md)。

### 可选：局域网访问 DSH Web

`dsh-lan-web-access/cordis.patch.yml` 会将 host webserver 绑定到所有网卡的 `0.0.0.0:49308`。这不是机器人或桥接的依赖项；只有需要局域网访问时才安装，且应确认防火墙和网络访问控制仅开放给预期设备。

## 架构

```text
QQ 客户端
   ⇅
SnowLuma / OneBot v11
   ├── Aurabot（DSH 插件）── QQ 对话、人格、记忆、模块、Web 面板
   └── qq-bridge（Node 服务）── DSH Web API、qq-chat presets、MCP、管理控制台

AstrBot 插件目录：开发时的功能/数据结构参考，不作为运行时
```

## 测试与文档

- Aurabot 测试：进入 `dsh-aurabot/` 后运行 `npm test`。
- 桥接离线自检：进入 `dsh-bot/` 后运行 `npm run self-test`；其他检查命令见该目录的 `package.json` 和安装指南。
- [Aurabot 用户手册](dsh-aurabot/docs/USER-MANUAL.md)
- [桥接 DSH 安装指南](dsh-bot/docs/guides/DSH_SETUP.md)
- [桥接文档索引](dsh-bot/docs/README.md)

## 数据与凭据

配置文件、QQ 令牌、聊天记录、记忆、知识库和日志应按私密数据管理。只在本机填写真实凭据；不要将 `config.json`、数据目录或带密钥的日志提交到 Git。机器人只开放给明确配置的账号和会话。
