# Phase 0 · 源码调研与技术选型

> ⚠️ **本文是 Phase 0 的历史快照，不作为最终决策依据。**
> 决策落定后（见 [decisions.md](./decisions.md)），**D1 已修订：协议通道 `douyin-im` 整体移除，本期只做浏览器 CDP**。
> 因此本文中所有「建议引入 douyin-im / 双 Adapter」的结论**均已被否决**，仅保留其调研价值。


> 状态：**已完成**（2026-12-08）
> 方法：浅克隆全部参考仓库到 `research/vendor/`，逐文件读源码；GitHub REST API 核对元数据；npm registry 核对第三方依赖。
> 所有结论附 `文件:行号` 或符号名。**未在真机验证的一律标注「未验证」，不写成"应该支持"。**

---

## 0. 结论摘要（先看这七条）

| # | 结论 | 影响 |
|---|---|---|
| 1 | DSH 已内建 IM 子系统（`ctx.im`：消息落地、按会话 seq、去重、托管会话、幂等回执、`im/message` 与 `im/before-send` 瀑布） | 需求书里的「事件总线 / 队列 / 会话路由 / 发送回执」**不应自建**，应复用或对齐 |
| 2 | DSH 当前版本 `0.2.3-alpha.4`，IM 子系统位于 `packages/experimental/` | 处于 alpha/experimental，**必须做隔离层**，不能把业务直接焊在 `ctx.im` 上 |
| 3 | Aurabot（v1.3.2）不向 DSH 注册任何服务，模块 API v1 的语义绑死 `private:<QQ>` / `group:<群号>` 与 OneBot 消息段 | 方案 A（纯模块）只能做「私信只读」级别；无法承载评论线程与策略引擎 |
| 4 | 抖音接入有两条真实路径：**CDP 浏览器** 与 **`douyin-im@1.1.0` 协议 SDK** | **后续决策 D1 修订：只保留 CDP，协议通道整体移除**（见 decisions.md） |
| 5 | **「网友 @主人」事件拿不到**：通知面板类型只有 `mention/comment_reply/like_danmaku/follow`，且都是**机器人账号自己的**通知 | Mode D 只能在「主人作品评论轮询 + 文本 @ 解析」范围内做，不能做成实时事件；UI 必须显式标注 |
| 6 | 视频多模态**确实存在可复用实现**（LockyBee：按时间抽帧 + 分镜合图 + 本地 whisper），但依赖 ffmpeg + Python + 模型目录 | Phase 3 是「集成 + 改造」而非「从零发明」，但部署形态会被拉重 |
| 7 | 两个高价值仓库**无 License**（`muxicangxin/dsh-douyin`、`WangJiu-czy/dsh-bot-v2`） | 只能当行为规格读，**不能复制代码**；`dsh-bot-v2` 恰好是最接近目标架构的实现，这条限制必须写进合规基线 |

**选型：方案 C′**（DSH 原生插件为主干 + 抖音 Channel 双 Adapter + 自建策略引擎 + Aurabot 人格/记忆按语义借鉴而非代码复用）。理由见 §5。

---

## 1. 仓库清单（快照）

```
vendor             sha       提交日      License      语言      体量     维护信号
dsh                da0d984   2026-12-05  MIT          TypeScript 480MB   292k★，周更
dsh-aurabot-qq     18a2f68   2026-12-06  MIT          JavaScript 49MB    825★，62 open issues
dsh-bot-v2         3dbe549   2026-11-03  ⚠ 无         JavaScript 34MB    0★，个人工作区副本
dsh-douyin         356427f   2026-11-27  ⚠ 无(*)      JavaScript 1.4MB   0★，活跃
dsh-douyin-agent   9c49833   2026-11-12  MIT          JavaScript 7.5MB   114★，29 open issues
dsh-whale-douyin   7343ce8   2026-11-09  MIT          JavaScript 7.1MB   0★，LockyBee 派生
douyin-agent-bridge b878291  2026-11-12  MIT          JavaScript 2.8MB   2★
dsh-douyin-bridge  6e4bb7f   2026-10-27  MIT          JavaScript 1.0MB   1★，已停更
dsh-douyin-on-base 133708b   2026-10-30  MIT          JavaScript 553KB   6★
douyin-cli         f9b7366   2026-11-13  MIT          JavaScript 1.6MB   332★，65 fork
dsh-aurabot-douyin f975784   2026-11-11  MIT          JavaScript 423KB   0★，单提交
aurabot-mod-douyin-chat 022887d 2026-11-11 MIT         JavaScript 272KB   0★，单提交
```

`(*)` `dsh-douyin` 的 `package.json` 写 `"license": "MIT"`，但**仓库内无 LICENSE 文件**，GitHub 侧 license 为 null。法律上属「声明意图但未授权文本」，按**不可复制**处理。

---

## 2. DeepSeek Harness 提供的能力（只列对项目有决定性的）

版本 `0.2.3-alpha.4`（`vendor/dsh/package.json`）。核心设计：**一切皆插件**，无特权内核，注册即副作用、卸载即撤销（`docs/architecture.zh.md` 开头）。

### 2.1 插件契约

`vendor/dsh-aurabot-qq/src/host.js:67-68`：

```js
export const name = 'aurabot'
export const inject = ['agents','sessions','webServer','timer','workspaceRegistry','attachments','systemPrompt','llm']
export function apply(ctx) { ... }
```

即：**命名导出 `name` / `inject` / `apply(ctx)`**，通过 `ctx.<service>` 使用宿主服务，`ctx.effect()` 挂可逆副作用。`inject` 是声明式依赖，缺服务则不启动。

### 2.2 核心服务键

`docs/architecture.zh.md`「核心包」表：

| 服务键 | 职责 |
|---|---|
| `ctx.sessions` / `ctx.sessionData` | `SessionEvent` 定义、只追加日志、内存存储 |
| `ctx.systemPrompt` | 提示词片段与工具 schema 组装（含 `variable()` 插值） |
| `ctx.tools` | 作用域化工具注册表 + 把关执行流水线 |
| `ctx.agents` / `ctx.agentLoop` | Agent 接口与默认驱动器 |
| `ctx.llm` | 消息/流式词汇表 + 适配器 seam |

### 2.3 Agent Loop 的真实形状

`docs/agent-lifecycle.zh.md` 的时序图给出权威事件序列：

`followup → agent/inbox/* → turn/start → system-prompt/assemble → agent/pre-step → agent/request → llm/stream → assistant/message → tool/call → tools/pre-execute → execute → tool/result → step/end → turn/end`

三个扩展点对项目直接有用：

- `agent/pre-step`（瀑布）：可在**每步之前**改写消息集合 —— 这是「按需注入记忆」的正确挂载点，不需要自己拼 prompt。
- `agent/request`（瀑布）：改请求体（模型、温度、工具集）。
- `agent/request-error`：上下文溢出重试。

**这意味着需求书里「不要退化成 消息→拼 prompt→单次调用→发送」是可满足的**：把社交动作做成工具、把记忆注入挂在 `pre-step`，Agent 自然会多步决策。

### 2.4 IM 子系统（最重要的发现）

`docs/subsystems/im.zh.md`。能力边界：

| 已有能力 | 对应需求书条目 |
|---|---|
| `ctx.im.sources.provide` 运行时投接纳规则 | 「功能开关 / 触发策略」的持久层 |
| `ImChatKey = ${bot}\|${chat.id}`、`ImMessageKey`、每会话递增 `seq` | 「消息去重」「历史读取」 |
| `ctx.im.history.after/before/get/latest` | 「历史消息读取」「漏消息补偿」 |
| `ctx.im.sessions.ensure/deliver/reset/bind/agent` + 投递模式 `steer/followup/inject` | 「Session 路由」「同会话串行、不同会话并行」「人工接管后不打断」 |
| `ImSendResult = confirmed/failed/uncertain/partial` + `operationId` 幂等回执（`im_receipts`） | 「发送回执」「幂等控制」「不重复发送」 |
| `im/message` 瀑布（插件可先接管，再交给 dispatch 会话） | 「Trigger Policy 先于 Agent」 |
| `im/before-send` 瀑布（可改内容或 `drop`） | 「Delivery Policy 发送前复检」 |
| `ImMediaStore` 接收侧拒绝回环/私有/链路本地地址、不跟随重定向、DNS 只判一次 | 「外部内容不可信」 |
| `im_telegram` 等按平台的游标/peer 缓存域 | 「断线恢复游标」 |

**结论：需求书 §12 的事件流水线，DSH 已实现 70%。** 自建一套并行的是净损失。

### 2.5 UI 扩展

`dsh.client` 字段 + `slots` 注入。`vendor/dsh-aurabot-qq/client/client.js:10656-10659`：

```js
slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, AurabotPage))
slots.inject('sidebar.panellist', () => slots.register({ name:'sidebar.panellist', id: PANEL_ID, order: 20, label: () => 'Aurabot' }, WhaleIcon))
```

即：一个侧栏图标 + 一个整页 React 应用，通过 `ctx.webServer.register` 暴露后端接口（`host.js:755`）。**Web 管理界面不需要另起前端工程。**

### 2.6 Agent Preset

`vendor/dsh-aurabot-qq/cordis.patch.yml` 示范了「按身份分档」的标准做法：`aurabot-private` / `aurabot-social` / `aurabot-subagent` / `aurabot-autotelic` 四个 preset，`aurabot-social` **不含任何本地工具**（无 shell / 无 fs / 无 web），只挂插件按会话下发的社交工具。

这正面回答了需求书「Social Agent 不允许访问 Shell / 文件系统」——不需要自己写权限系统，**用 preset 的工具集差异 + `ctx.tools.restrict` 即可**。

---

## 3. Aurabot 的真实边界

`vendor/dsh-aurabot-qq` v1.3.2，`src/` 169 个 JS 文件，最大单文件 `chat/hub.js` 4610 行。

### 3.1 模块 API（v1）

`src/modules/API.md`（473 行，随版本自动重写）。`src/core/modules.js:22` `API_VERSION = 1`。

模块形态：`modules/<id>/index.mjs` 导出 `{ id, name, api:1, defaults, settings, setup(api) }`，`setup` 返回的对象即对其他模块的导出；热加载（文件变更数秒内重载）。

`api` 的发送面**全部是 QQ 语义**：

- `api.send(chatId, text)`，`chatId` 格式 `private:QQ号` / `group:群号`（`API.md`「发消息」节明写）
- `api.sendSegments(chatId, [OneBot 消息段])`
- `api.onebot(action, params)` 直连网关
- 事件 `message` / `group/decide` / `send(OneBot 段)` / `onebot` / `onebot/state`

`api` 的**模型与数据面是可用的**：`api.dsh.get('llm'|'speechToText'|'tools')`、`api.ask`、`api.think`、`api.core.personas`、`api.lib('features/memory.js')`。

### 3.2 耦合判定（需求书要求的三条标准）

| 标准 | 结论 | 证据 |
|---|---|---|
| 能否在**不启动 QQ 网关**下单独实例化 Persona/Memory | ✗ 不能 | `inject` 含 `sessions/llm` 但不含 onebot；然而 `host.js:148 apply()` 内直接装配 `SnowLuma` 管理、outbox 补发（`host.js:412`）、网关预热探测（`host.js:450`）——整体是一个 QQ 宿主，无「只跑记忆」的装配分支 |
| 是否有稳定 Channel 抽象层 | ✗ 没有 | 没有 `Channel` 接口；会话键、白名单、主人判定、出站全部写死在 `chat/*` 与 `onebot/*`；`hub` 的 `deliver/sendText/sendVoice` 全部通向 OneBot |
| 存储能否指向外部 | ⚠ 部分 | 数据在 `~/.dsh/plugins-data/aurabot/` 下按 persona 分目录；记忆模块用 `storeOf(personaDataDir(cfg, personaId))`（`src/modules/memory/index.js:56`），可读但无导出接口 |

**判定：三条中 0 条完全成立，1 条部分成立 → 方案 C（选择性复用）而非方案 A/B。**

### 3.3 顺带发现（避免踩空）

- `src/modules/video-understand/engine.js`（741 行）**确实做视频理解**，但取流依赖 `api.core.onebot.call('fetch_ptt_text', …)`（`:490-492`），即**只理解 QQ 聊天里收到的视频**。抖音作品理解不能直接套用。
- `src/modules/contacts/index.js:120` 监听 `onebot` 事件处理好友/加群申请 —— QQ 专属。
- `src/persona/personas.js`（258 行）是**纯文本装配**，可整段借鉴。
- `src/features/memory.js`（4050 行）耦合点是 `chatId` **字符串约定**（`private:` / `group:` 前缀判断，见 `:294-298`），不是网络调用 —— 语义可迁移，代码不建议复制。

### 3.4 dsh-bot-v2：最接近目标架构，但不可用

`vendor/dsh-bot-v2` = 「Aurabot + 抖音 + 局域网 Web」合并工作区。它已经实现了本项目想要的形态：

| 文件 | 内容 |
|---|---|
| `dsh-aurabot/src/core/im-adapters.js` | 通用 IM 适配器注册表：`register(identity, adapter)` / `onMessage` / `send` / `receive`，键 = `platform + accountId`，带 generation 失效保护 |
| `dsh-aurabot/src/douyin/im-adapter.js` | 抖音 IM 适配器（381 行）：回执分类、游标账本、outbox 幂等、seq 比较、@ 解析 |
| `dsh-aurabot/src/douyin/im-sdk.js` | 对 `douyin-im` 的封装，强制 `autoLoad:false, localState:false`，数据目录 0700 校验 |
| `dsh-aurabot/src/douyin/{browser,site,duty}.js` | 浏览器侧：页内 `fetch` 调 `/aweme/v1/web/comment/list/`、`aweme/detail`、`tab/feed`、`user/profile/other` |
| `dsh-aurabot/src/modules/douyin-bridge/index.js` | 模块形态接入，声明「不负责浏览器操作」 |

**但：无 License。** 只能作行为规格（clean-room：读行为与错误码语义，自己写实现），**不得复制代码、不得照抄文件名结构到逐行对应**。这一条已写入 §6 合规基线。

---

## 4. 抖音能力的真实分布

### 4.1 两条技术路径

| 路径 | 代表实现 | 机制 | 拿到什么 | 风险 |
|---|---|---|---|---|
| **A. 浏览器 / CDP** | `dsh-douyin`（SSH exec 到远程 CDP 桥）、`dsh-douyin-agent`（Playwright 专用浏览器） | 打开页面，DOM 读取 + 页内 `fetch` 调 web 接口 | 推荐流、搜索、作品、评论、楼中楼、通知面板、私信、截图、下载 | 风控/验证码；页面结构变更；需长驻浏览器 |
| **B. 协议 SDK** | `dsh-bot-v2` 用 `douyin-im@1.1.0`；`dsh-douyin-on-base` 自述「零浏览器」 | 直接跑抖音 IM 私有协议（protobuf over ws） | 私信、群聊消息（含 @、引用、图片/表情/视频/文件） | **私有协议**；需显式登录；封号与条款风险最高；依赖 `node:sqlite` |

关键差别：**B 没有评论区**。`douyin-im` 是 IM SDK（npm 描述：「TypeScript SDK for Douyin private messages and group chats」），评论/楼中楼只能走 A。

### 4.2 私信

`dsh-douyin`（路径 A）的策略细节，直接决定「能不能做实时」：

- `dy_douyin_dm_list` / `dm_read` 是**显式打开会话**才读内容；`dm_watch` 只**只读会话列表预览**，不打开会话（`README.md`「私信 → autonomy watcher」节）。
- 默认 3s 轮询 `/chat`，指纹 = 会话名 + 最后一条预览 + 归一化时间；**要求连续 2 次 tick 都出现才投递**（`dmWatchConfirmTicks=2`），代价是事件晚约一个间隔。
- 首次读取**只建基线**，历史不投。
- ⇒ **「实时私信」实际是 3~6s 延迟的预览级事件**，要读全文仍须二次打开会话（会改变已读状态风险）。

路径 B（`douyin-im`）是真正的消息推送 + 每会话 seq 游标，语义完整（`im-adapter.js` 的 `consume()` 有 seq 单调校验、id 去重、游标落盘）。**（当时结论）B 是唯一干净路径；（D1 修订后）B 被否决，A 的降级方案成为唯一路径，代价是私信实时性受轮询/被动监听能力限制。**

### 4.3 评论与楼中楼

- `dsh-douyin`：`dy_douyin_comments` 打开视频页读评论，最多点 20 个「展开回复」按钮后重新 list 合并（`README.md` 工具表）。→ 楼中楼**部分**，且依赖 DOM。
- `dsh-bot-v2/site.js:184`：页内 `fetch('/aweme/v1/web/comment/list/', {aweme_id, cursor, count:20})`，但 `parseComments`（`:84`）**只取顶层评论、只留 8 条、只留昵称/文本/点赞**，丢弃 `reply_comment`、`text_extra`（@ 信息）。→ 有接口路径，但没做楼中楼与提及解析。
- `douyin-cli`（332★）：能力最全（全量评论 + 嵌套回复 + 运营看板），但**不是插件**，是 CLI + 外部 Bridge Framework（`lib/client/bridge-client.js` 连 `127.0.0.1:19422`，带多账号路由与写护栏）。复用它 = 额外部署一个来历不明的本地服务，**性价比低**，但它的 `reply-strategy.md`、`dedup.js`、`audit.js` 值得作为策略参考。

**写入侧限制（重要）**：`dsh-douyin` 的 `dy_douyin_comment_reply` 只能回**1 小时内**的评论（超过返回 `E_STALE`），且要在「热门排序」的评论列表里能找到目标，找不到返回 `E_NOT_FOUND`。这是页面能力上限，不是实现偷懒 —— **「回复旧评论」在路径 A 上不可靠**，产品上必须承认。

### 4.4 通知与 @

`dsh-douyin/lib/notify-watch.js:33-37` 的类型枚举：

```
mention: '@提及'      comment_reply: '回复评论'
like_danmaku: '赞了弹幕'   follow: '新关注'
```

来源是**机器人账号自己的**「通知/互动消息」面板，且必须开面板才能读到（`notifyList` 固定走独立 notify tab）。触发方式：角标 DOM + 远端 MutationObserver + fetch/XHR 包装，仅当角标/网络真变化才开一次面板读完即关。

⇒ **能拿到**：别人 @ 机器人、别人回复机器人的评论、点赞、关注。
⇒ **拿不到**：别人 @ **主人**（那是主人账号的通知，机器人账号看不到）。

再核 `dsh-bot-v2/duty.js`：`atOwner` 字段（`:30`、`:465`、`:628`）语义是**机器人发评论时 @ 主人**，并计入每日配额，**不是**监听别人 @ 主人。

**Mode D 的可行边界（修正需求书预期）**：
- 可以：轮询**主人作品**的评论列表，解析评论文本中的 `@主人昵称` 与 `text_extra` 提及项 → 这是「拉」不是「推」，延迟 = 轮询间隔，且只在 CreatorWatch 覆盖的作品范围内。
- 不可以：全站范围的「有人 @ 了主人」实时事件。
- UI 必须写明：「仅限已监控作品 + 轮询发现，非实时通知」。

### 4.5 视频多模态的真实程度

| 实现 | 是否真抽帧 | 是否有分镜 | 是否有 ASR | 取流方式 |
|---|---|---|---|---|
| `dsh-douyin-agent`（LockyBee，MIT） | ✅ | ✅ `storyboard` manifest | ✅ 本地 whisper / MiMo / MiniMax 三后端 | `media/index.mjs` 的 `MediaAdapter`，ffmpeg + ffprobe + `local_whisper.py`（Python） |
| `dsh-douyin`（无 License） | ⚠ 只下载原片 | ✗ | ✗ | `dy_douyin_download` 存 mp4/图集，不分析 |
| Aurabot `video-understand` | ✅ | 未知 | ✅ | **仅 QQ 聊天内视频**（`engine.js:490`） |
| `douyin-agent-bridge` | 声称「视频学习」 | — | — | 未验证 |

`dsh-douyin-agent/chat-agent.mjs:133` 这条断言最能说明它的严格程度：

```js
if (… observation.understandingScope !== 'card-cover-and-timed-video-sampling'
   || (observation.frames || []).filter(f => f.videoId === observation.sharedWork.videoId).length < 2)
  throw new Error('群视频理解需要同一分享消息的实际分时画面。')
```

即：**没有 ≥2 帧同一视频的真实画面，就拒绝回复**。这正是需求书「不许只凭标题/文案声称理解画面」的工程化写法，值得直接沿用这个不变量。

同时要接受它的诚实边界（同文件提示词）：抽帧理解**不能声称逐帧看过全部**，无音轨证据**不能声称听过声音**。

### 4.6 其它仓库的定位

| 仓库 | 实际定位 | 是否采用 |
|---|---|---|
| `pcmxiao/dsh-douyin-bridge` | 私信入会话（2026-10 停更） | 参考，不依赖 |
| `Au-Cu/douyin-agent-bridge` | 私信+群聊，支持本机 Codex/DSH | 参考 |
| `dsh-douyin-on-base` | 内容模块（刷推荐流/视觉评估）+ 社交模块（douyin-im 零浏览器），设置面板三页 | **参考其模块切分**，不采用其协议路径为默认 |
| `dsh-aurabot-douyin` / `aurabot-mod-douyin-chat`（Kanzhenijuede，MIT，单提交） | 「Aurabot 驻扎抖音、读私信按人格回复、默认只读」最小原型 | **证明方案 A 可行但到此为止**（74KB / 41KB） |
| `dsh-whale-douyin` | LockyBee 派生，去内置 AI，接 whale-world 记忆 | 参考其「媒体与人格解耦」切法 |

---

## 5. 三方案对比与选型

| 维度 | A. 直接开发 Aurabot 模块 | B. Fork Aurabot，抽象通用 Channel | C′. DSH 原生插件 + 双 Adapter + 自建策略 |
|---|---|---|---|
| 能承载评论线程/作品监控 | ✗（chatId 语义装不下） | ⚠（要改 hub/outbox/白名单，等于重写一半） | ✅ |
| 复用 Aurabot 人格/记忆 | ✅ 直接 `api.use('memory')` | ✅ | ⚠ 需导入/适配（可接受，见下） |
| 复用 DSH 的 Session/工具/回执 | ⚠ 只能借 `api.dsh` | ⚠ | ✅ 原生 |
| 上游同步成本 | 低 | **高**（825★ 仓库周更、62 issues） | 中（只跟 DSH API，且 DSH 也 alpha） |
| 出站通道 | OneBot 专用，抖音发不出去 | 要新写 Channel | 本来就要写 |
| 许可证风险 | 低 | 低 | 低 |
| 结论 | 只做 Phase 2 的「私信只读」可用 | 不选 | **选** |

### 5.1 为什么「复用 Aurabot 人格/记忆」在 C′ 里仍成立

三条具体路径，按优先级：

1. **人格文本导入（Phase 1 必做）**：Aurabot 人格是纯文本 + `personas/` 目录（`src/persona/personas.js`），提供一次性 `persona import`，把人格正文写进我们的 Persona 表。零耦合、零许可风险。
2. **记忆只读导出（Phase 5 选做）**：读 `~/.dsh/plugins-data/aurabot/modules-data/...` 的存储，转成我们的 `contact_memory` 行。因为其耦合点是 chatId 字符串约定，映射规则可写死在导入器里，随上游变化只影响导入器。
3. **Aurabot 模块桥（不推荐，仅保留）**：写一个 Aurabot 模块把抖音事件转进我们的运行时。缺点：依赖 QQ 网关常驻，故障面变大。

> 人格/记忆的**长期权威副本放在本项目**，Aurabot 只作导入源。理由是需求书要求「人格版本管理」「记忆来源追踪」「联系人隔离」，Aurabot 现有实现不提供这些维度的显式 API。

---

## 6. 合规基线（写死，不可绕过）

1. **无 License 仓库**（`dsh-douyin`、`dsh-bot-v2`）只作行为规格阅读，不复制代码、不逐行改写、不在提交里粘贴其片段。允许复用「协议事实」（如 `checkCode 8610 = 明确拒绝`）与「接口路径」（如 `/aweme/v1/web/comment/list/`），因为这是对公开行为的描述。
2. **MIT 仓库**（其余）复用时在 `THIRD_PARTY_NOTICES.md` 记 `仓库 + commit sha + 复用文件 + 改动说明`。
3. ~~`douyin-im@1.1.0` 作为可选依赖~~ → **已按 D1 修订移除，不再引入。**
4. 不实现：绕过验证码、绕过风控、伪造设备指纹、批量养号、自动点赞关注、自动发布作品。
5. 所有真实发送默认关闭，出厂 `Observe`。

---

## 7. 未验证清单（Phase 1 必须闭环，否则对应能力降级为「不可用」）

> **更新（2026-12-08）**：决策落定后，本清单扩展为 V1–V15，权威版本见
> [`decisions.md`](./decisions.md) §待验证清单。新增项：V9 Owner 通知字段完整性、V10 双 Profile 并存、
> V11 群聊结构、V12 被动 WS 监听、V13 DSH 多模态入参、V14 评论 @ 解析、V15 双 Profile 通知面板互扰。

| # | 待验证 | 验证方式 | 失败后果 |
|---|---|---|---|
| V1 | `ctx.im` 是否允许**第三方平台**注册 adapter（`imConnector.registerPlatform` 的 adapter 契约是否只面向 Satori） | 写 30 行探针插件，注册 `platform:'douyin'` 观察是否被接受 | 退回自建 ChannelRuntime（dsh-bot-v2 形态），保留 ctx.im 适配点 |
| V2 | 评论列表 JSON 是否含 `text_extra`（@ 提及）与 `reply_comment_total` | 真机抓 `/aweme/v1/web/comment/list/` 响应 | 若否，Mode D 只能靠正则匹配昵称，准确率下降，需人工确认 |
| V3 | 楼中楼接口 `/aweme/v1/web/comment/list/reply/` 是否可用 | 同上 | 楼中楼退回 DOM 展开（限 20 条） |
| V4 | 抖音「群聊」是否出现在 `/chat` 会话列表、是否有独立 threadId | 真机核对 | `allowGroups` 配置项在 UI 置灰 |
| V5 | `douyin-im@1.1.0` 在 Node 22.13 + `node:sqlite` 下能否登录并收消息 | 隔离环境实测 | 路径 B 整体降级为「实验性，不提供」 |
| V6 | 发送回执 `serverMessageId` 与 `checkCode` 的稳定性 | 实测 20 次发送 | 回执判定退化为 `uncertain`，需人工核对 |
| V7 | 主人作品评论轮询的可行频率与风控阈值 | 灰度 | CreatorWatch 轮询下限上调 |
| V8 | 页面登录态失效的可靠识别 | 实测 | 只能靠人工巡检 |

---

## 8. 引用

- DSH：`docs/architecture.zh.md`、`docs/agent-lifecycle.zh.md`、`docs/subsystems/im.zh.md`、`docs/subsystems/tool-execution-pipeline.zh.md`、`docs/subsystems/client-modules.zh.md`
- Aurabot：`src/modules/API.md`、`src/host.js`、`cordis.patch.yml`、`src/modules/memory/index.js`、`src/modules/video-understand/engine.js`
- 抖音：`dsh-douyin/README.md`、`lib/notify-watch.js`、`dsh-bot-v2/dsh-aurabot/src/douyin/{im-adapter,im-sdk,site}.js`、`dsh-douyin-agent/{chat-agent.mjs,media/index.mjs}`、`douyin-cli/lib/client/bridge-client.js`
- 依赖：`registry.npmjs.org/douyin-im`（v1.1.0，MIT，deps: ws/protobufjs/react/react-dom/@zhin.js/logger）
