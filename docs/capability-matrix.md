# 能力矩阵 v0.2（依据 [decisions.md](./decisions.md) 更新）

> **2026-12-09 闭环更新**：完整上游底层私信收发闭环（`dmList`/`dmRead`/`dmSend` 测试006）、**V11 测试群 `7717004447167070757` 群 `@` 接收→生成→审批发送→回读全闭环**、**V13 DSH 多模态视觉（`attachments.saveImage` + `deepseek-flash`）**、**V14 评论 React Fiber `commentInfo` 读取、三层范围锁与正式定向楼中楼回复（`cid=7717098086065521471` confirmed）**、**DSH 侧边栏原生 `slots` 嵌入管理面板（Peer 免密 + 外部 `DYBO_ADMIN_TOKEN` 混合鉴权 + 全套 6 项可视化开关与聊天生成记忆/主人改人格）**及 Linux 三容器部署均已通过真实环境验证；本项目 **231/231** 与主上游 **310/310** 回归通过。剩余待办为 V9 新版通知浮层适配（可选）与 24h/72h 长跑观察，详见 [readiness.md](./readiness.md) 与 [probes.md](./probes.md)。

> 状态词只有六种（与 [probes.md](./probes.md) 一致）：
> **已实现**（代码在仓库）· **Mock 验证**（单测跑通）· **真实环境验证**（真浏览器/真容器跑通）·
> **部分支持**（可行但有硬限制，必须写进 UI）· **尚未验证**（没跑过）· **不支持**（无合规路径或本期不做）。
> 证据列给源码位置或探针编号；`V*` 见 decisions.md 待验证清单。

---

## A. 双账号与身份

| 能力 | 状态 | 证据 / 限制 | 做法 | 期 |
|---|---|---|---|---|
| 两个 Profile 同时登录 | **unverified** (V10) | 参考实现均为单账号；`dsh-douyin` 用单 profile 名 | 两个 `user-data-dir` + 两套 CDP 端点，独立进程 | P1/P2 |
| 两账号独立登录态 | unverified (V10/V15) | — | 各自 cookie 库，互不复制 | P2 |
| 两账号互不干扰 | unverified (V15) | 同机双 Chromium 实例内存占用上升 | 分开进程；通知面板读取全局串行 | P2 |
| Owner 只读（代码级） | full | 设计项 | `readOnly` 通道，写方法抛 `E_OWNER_READONLY` | P1 |
| 主人识别用稳定 UID | full | `dsh-douyin` `dm-owner.txt` / `isOwner`；`dsh-bot-v2` `row.ownerId` 比对 | 配置 `accounts.owner.uid`，纯数字校验 | P1 |
| 多管理员/授权用户 | full | 参考实现只有白名单 | `trustedUsers[]` + 等级 | P2 |
| 管理员身份不可由网友消息获得 | full | 设计项 | 身份只从 `actorId ∈ trusted/owner` 判定，且**不看昵称** | P1 |
| Avatar 自述 AI 身份 | full | 纯提示词 | Persona 强制段落 | P1 |
| 登录失效检测 | 尚未验证 (V8) | `E_LOGIN_REQUIRED`/`E_CHALLENGE` + 验证码浮层探针 | 双信号；命中即停写 | P2 |
| 三模式启动参数（headless/xvfb/remote-cdp） | **已实现 + Mock 验证** | `planLaunch()` 单测；`--remote-debugging-address` 恒为回环 | `src/channel/cdp/launch.ts` | P2 ✅ |
| 一账号一容器 / 独立 Profile | **已实现**（未构建） | `deploy/docker-compose.yml` 两个 sidecar + 独立卷 | 目标机构建后回填 probes | P2 |
| CDP / noVNC 不暴露公网 | **已实现**（未实测） | CDP 不映射宿主端口；noVNC 仅绑 127.0.0.1 | 按 deploy §5 检查单核验 | P2 |

---

## B. Owner 感知（本期核心）

| 能力 | 状态 | 证据 / 限制 | 做法 | 期 |
|---|---|---|---|---|
| 主人作品新增评论 | full | 作品列表 + `/aweme/v1/web/comment/list/` 增量（`dsh-bot-v2/site.js:184`） | 游标 + 集合差 | P4 |
| 主人被 @ 通知 | **unverified** (V9) | 通知面板类型含 `mention`（`dsh-douyin/lib/notify-watch.js:33`），但字段完整性未知 | 优先通知；缺 ID 则页面补充查询 | P4 |
| 主人评论被回复通知 | unverified (V9) | 同上，`comment_reply` 类型 | 同上 | P4 |
| 通知含作品/评论/线程/用户 ID | **unverified** (V9) | 待实测；`dsh-douyin` 的通知对象有 `id/actor/type/text`，**未见 workId/commentId** | 若无 → 点开通知取 URL 得 workId，再定位评论 | P4 |
| 主人作品及评论上下文 | full | 作品页读评论 + 楼中楼 | 通道读接口 | P4 |
| Owner 通知 → Avatar 回复 | full | 设计项（跨账号） | `receivedBy='owner'` / `sendAs='avatar'` | P4 |

**风险**：若 V9 证明 Owner 通知不提供可用 ID 且页面补充查询不稳定，Mode D 与 CreatorWatch 的实时性会退化为「轮询周期级」，UI 必须如实显示。

---

## C. 私信（Avatar）

| 能力 | 状态 | 证据 / 限制 | 做法 | 期 |
|---|---|---|---|---|
| 收私信（会话发现） | **已实现（待真机）** | `readChatRowsScript` 解析会话行；会话 ID 需真机核验 | `src/channel/dom/scripts.ts` | P2 |
| 读历史 | full | `dy_douyin_dm_read`（≤50 条/次） | 读 + 落库 | P2 |
| 被动 WS 监听 | **已实现 + 真实环境验证（机制）** | CDP `Network.webSocket*` 四个事件在真实 Chrome 158 上双向拿到帧；见 probes §2 | `src/channel/cdp/ws-observer.ts` | P2 ✅ |
| 轮询级兜底 | 部分支持 | `dm_watch` 3s + 两轮确认 → 3–6s 延迟，仅预览；**不得称为实时推送** | 降级路径，UI 显示 source=poll | P2 |
| 发私信 | full | `dy_douyin_dm_send` 精确定位 + 回读验证 | 写接口 + 回执 | P2 |
| 连续消息合并 | full | 参考实现无 | debounce（默认 8s） | P1 |
| 图片/表情/视频卡片 | partial | `dsh-douyin/sharepage.js` 可解析分享卡片；图片/表情需 DOM/帧解析 | 媒体管线 | P3 |
| 语音 / ASR | **部分支持** | `media/audio.ts` 抽音轨已实现；**转写需注入函数**，未注入时明确报「听不到」 | P3 |
| OCR | 部分支持 | 依赖视觉模型读画面文字，无独立 OCR 步骤 | P3 |
| 人工接管 / 暂停 | full | DSH sessions + 本地标志 | 会话级 | P1 |

---

## D. 群聊（Avatar，本期实现）

| 能力 | 状态 | 证据 / 限制 | 做法 | 期 |
|---|---|---|---|---|
| 群结构探针 | **真实环境验证** | `readChatRowsScript` + `readGroupMembersScript` + `probes/page-shape.ts --preset groups` 已在 Owner/Avatar 实测通过 | `conversationType=2` + 纯数字 `groupId` | P2 ✅ |
| 群聊监听 | **真实环境验证** | `AvatarGroupWatcher` 在测试群 `7717004447167070757` 实测自动捕获 `group.mention` 并完成审批发送回读 | `src/runtime/watchers.ts` | P2 ✅ |
| 独立群 Session | **真实环境验证** | `dy:{avatar}:group:{gid}` 已在真机测试群验证 | `dy:7497125513350530106:group:7717004447167070757` | P1 ✅ |
| 群成员身份识别 | partial | `readGroupMembersScript` 读取 `conversationStore` 成员表；完整成员角色仍需扩展 | 缓存成员表 + 角色 | P5 |
| 群上下文（最近 N 条） | **真实环境验证** | `listRecentConversationTurns` 按 `groupId` 物理隔离 + `wrapUntrusted` | 读 + 截断 | P5 ✅ |
| 群 @ / 引用触发 | **真实环境验证** (V11) | `readMessagesScript` 从 React Fiber `mentionedUsers` / `ext['s:mentioned_users']` / `richTextInfos(infoType=1)` 解析 `mentionIds` 与 `quoteSeq` | 测试群实测通过 | P5 ✅ |
| 群内视频分享理解 | partial | 分享卡片 → workId → 媒体管线 | 复用 P3 | P5 |
| 群白名单 / 每群配置 | full | 设计项 | 配置覆盖 | P5 |
| 自主参与讨论 | partial | 需要判断模型 + 频率闸门 | 默认关闭 | P5 |
| 群公开上下文与私信记忆隔离 | **已实现 + Mock 验证** | `group:<gid>` 与 `dm:<uid>` 互不可见 | 检索层强制 | P2 ✅ |

---

## E. 评论区 @ 触发

| 能力 | 状态 | 限制 | 期 |
|---|---|---|---|
| Mode A 关闭 | full | — | P1 |
| Mode B 主人 @ 机器人 | full | 通知 `mention` + `isOwner` | P2 |
| Mode C 网友 @ 机器人 | full | 同上 | P2 |
| Mode D 网友 @ 主人 | **partial** | Owner 通知（V9）或 作品评论轮询 + `text_extra` 解析（V14）；非全站实时 | P4 |
| Mode E 组合 | full | 规则表 OR，命中冻结 | P2 |
| 作品范围限定 | full | 白/黑名单 + 时间窗 | P4 |
| 回复目标定位 | partial | 「正文片段/作者」匹配；低可信不发 | P4 |

---

## F. 评论读取与回复

| 能力 | 状态 | 限制 | 期 |
|---|---|---|---|
| 读评论列表 | **真实环境验证** | 页面 DOM React Fiber `commentInfo` 主路径（实测 `/video/` 与 `/note/` 均有效）；无签名直接 `fetch` 被服务端返回空 | P2 ✅ |
| 楼中楼 | **已实现** | `/aweme/v1/web/comment/list/reply/`；DOM 展开作为兜底 | P2 ✅ |
| @ 提及解析 | **真实环境验证** | React Fiber `commentInfo.textExtra[].userId` → `mentionIds` 已在真机作品实测 | P2 ✅ |
| 回复评论 | **真实环境验证** | `BrowserChannel.send(comment)` 按精确 `cid` 真实鼠标点击展开抽屉→回复→自然节奏输入→提交，在测试作品 `7705836040930126457` 实测 `confirmed`（`cid=7717098086065521471`）；命中验证弹窗时自动识别并返回不可重试 `E_CHALLENGE_REQUIRED` | P2 ✅ |
| 回复后回读验证 | **真实环境验证** | `verifyCommentSentScript` 校验新服务端 `cid` 已在真机实测命中；未确认返回 `uncertain` 绝不伪造成功 | P2 ✅ |
| 删除自己评论 | full | 需 confirm，仅 Owner 工具 | P4 |
| 他人作品下评论 | partial | 技术可行，风险高 | 默认关，`ownerRequestedOnly` |

---

## G. CreatorWatch（本期）

| 能力 | 状态 | 限制 | 期 |
|---|---|---|---|
| 作品列表/指定作品 | full | 主页 + `user/profile/other` | P4 |
| 新评论检测（增量） | full | 游标 + 集合差 | P4 |
| 单作品独立策略 | full | `works[]` 覆盖 | P4 |
| 主人是否已回复 | partial | 列表作者身份交叉验证 | P4 |
| 机器人是否已回复 | full | 本地 `replied` 表 | P4 |
| 回复价值判断（提问/闲聊/广告） | partial | 规则前置 + LLM 分类 | P4 |
| 视频视觉理解 | full | P3 管线 | P4 |
| 遗漏事件补偿 | partial | 轮询窗口内尽力补偿 | P4 |
| 8 种监控模式 | full | 配置枚举 | P4 |
| 主人作品/他人作品独立规则 | full | 两套配置 | P4 |

---

## H. 媒体（D3：抽帧 + DSH 多模态）

| 能力 | 状态 | 限制 | 期 |
|---|---|---|---|
| 元数据 | full | `/aweme/v1/web/aweme/detail/` | P3 |
| 下载原件 | full | ≤300MB，图文落图集 | P3 |
| FFmpeg 抽帧（可配 fps/数量/分辨率） | full | `dsh-douyin-agent/media/index.mjs` 思路（MIT） | P3 |
| 分镜合图 | full | 同上 `storyboard` | P3 |
| 指定时间点取帧 | full | `-ss` 精确 seek | P3 |
| 图片压缩 | full | 长边 ≤1024，单帧 ≤1.5MB | P3 |
| DSH 多模态输入 | **真实环境验证** (V13) | `attachments.saveImage` 注入图片附件，真机探针 `probes/dsh-vision-smoke.mjs` 通过 | P3 ✅ |
| DeepSeek Flash 视觉 | **真实环境验证** (V13) | `deepseek-official/deepseek-flash` 准确识别合成测试图颜色与形状 | P3 ✅ |
| OCR（视觉模型代做） | full | 不引入独立 OCR | P3 |
| ASR | partial | 走 DSH 语音能力/云端；缺失显式标注 | P3 |
| 作品理解缓存（三元组） | full | 自建 `video_cache` | P3 |
| 「无画面不许说」不变量 | full | `chat-agent.mjs:133` 同类硬断言 | P3 |
| 本地 GPU 模型 | unavailable | —— 本期不做 | — |

---

## I. 记忆与人格

| 能力 | 状态 | 限制 | 期 |
|---|---|---|---|
| 人格定义与版本 | **已实现 + Mock 验证** | 版本递增、active 唯一、可回滚；Prompt 强制 AI 身份声明（`src/agent/persona.ts`） | P2 ✅ |
| 人格 Prompt 注入 | **已实现** | DSH `systemPrompt.variable('aurabot_douyin_persona')` 已接线；真实宿主注入待验 | P2 |
| 跨会话一致 | 已实现 | 人格存库按 id 取 active，所有 Session 共用一份 | P2 ✅ |
| 联系人档案 | **已实现 + Mock 验证** | `profile.upsert()` 合并事实；`rememberFrom` 自动落档 | `src/agent/profile.ts` | P2 ✅ |
| 长期记忆写入/检索 | **已实现 + Mock 验证** | 纯 JS BM25 + 重要性加权 + 指数遗忘，无向量库（`src/agent/memory.ts`） | P2 ✅ |
| 重要性/时间衰减 | **已实现 + Mock 验证** | `bm25 × (0.5+importance) × 0.5^(age/halfLife)`，半衰期可配 | P2 ✅ |
| 联系人隔离 | **已实现 + Mock 验证** | `readableScopes()` 覆盖私信/群/公开/主人四类，检索层强制 | P2 ✅ |
| 群记忆与私信记忆隔离 | **已实现 + Mock 验证** | `group:<gid>` 与 `dm:<uid>` 互不可见 | P2 ✅ |
| 长期记忆自动提取 | 尚未验证 | PR-11 未做（当前只能显式 `remember`） | P2/P4 |
| 关系记忆 / 情绪衰减 | 尚未验证 | PR-12，可选模块、默认关 | P5 |
| 记忆编辑/删除/来源追踪 | **已实现**（仓储 + 控制台删除） | 搜索/列表/删除均可用；批量编辑待做 | P2 ✅ |
| Agent 工具（读评论/楼中楼/作品/看视频/查记忆） | **已实现 + Mock 验证** | 随回合下发；宿主是否回传工具调用待真机确认 | P2 ✅ |
| 管理接口鉴权 | **已实现 + Mock 验证** | `DYBO_ADMIN_TOKEN` 存在即强制；未配置在能力清单标红 | P2 ✅ |
| 记忆自动抽取（规则层） | **已实现 + Mock 验证** | `extractCandidates()` 7 条规则 + `worthRemembering()` 过滤；LLM 二次判定未接 | P2 ✅ |
| 关系记忆（affinity + 衰减） | **已实现 + Mock 验证** | 关闭即 no-op，不留暗桩；长期不互动回归 0.5 | P2 ✅ |
| 情绪（nudge + 衰减） | **已实现 + Mock 验证** | 半衰期可配；`describe()` 关闭时返回空串 | P2 ✅ |

---

## J. 事件与运维

| 能力 | 状态 | 限制 | 期 |
|---|---|---|---|
| 事件持久化 | full | `ctx.im` 或自建 ledger | P1 |
| 跨账号跨来源去重 | full | 四级 dedupe key + 字段补全 | P1 |
| 优先级队列 | partial | `ctx.im` 无优先级 | 自建 `priority` | P1 |
| 同会话串行 | full | `ctx.im.sessions` 或本地锁 | P1 |
| 失败重试 | full | 指数退避 + 上限 | P1 |
| 断线恢复 + 补偿 | partial | 游标 + 补查 | P2 |
| 发送回执 | full | `confirmed/failed/uncertain/partial` | P2 |
| 审计（含「为什么忽略」） | full | `audit` 表 | P1 |
| 配额/频率 | full | 参考实现 40/日 8/会话 5s → 全部改配置 | P1 |
| 热更新 | full | 快照 + 在途不换语义 | P1 |
| 急停 | full | delivery 强制 drop | P1 |

---

## K. UI

| 页面 | 期 | 依赖 |
|---|---|---|
| Dashboard（含双账号状态） | **已实现（API + 控制台页）+ Mock 验证** | 七个指标全部来自真实查询；`/console` 单文件页 | P2 ✅ |
| Automation Settings | **已实现（GET/PUT）+ Mock 验证** | PUT 走同一套 `validateConfig`，非法配置 400 且不落盘 | P2 ✅ |
| Inbox（含忽略原因） | **已实现（API）+ Mock 验证** | 每条事件带 audit 链，可回答「为什么忽略」 | P2 ✅ |
| Contacts | P2 | `contact` |
| Persona | **已实现（API）+ Mock 验证** | 版本递增、Prompt 回读；编辑页在 P5 | P2 ✅ |
| Creator Watch | P4 | 作品/评论接口 |
| Memory | **已实现（API）+ Mock 验证** | 列表/检索/删除；页面在 PR-13 | P2 ✅ |
| Video Library | **已实现（仓储）** | 缓存表 + 失效接口；列表页在 P5 | P3 |
| System Settings（双账号/通道/模型） | P1 | 配置 schema |

---

## L. 不可做（UI 必须显示原因）

| 项 | 原因 |
|---|---|
| 全站「有人 @ 主人」实时事件 | 平台不提供；仅通知面板 + 已监控作品轮询 |
| 回复超过 1 小时的评论 | 页面能力上限 |
| Owner 自动发送 | 决策 D2 硬禁止（代码拦截） |
| 无浏览器环境下的任何能力 | 协议通道已按 D1 移除，本期只有浏览器一条路 |
| 本地 GPU 视觉模型 | 决策 D3 排除 |
| 保证不漏消息 | 轮询/监听天然有窗口，只能尽力补偿 |
| 逐帧理解整条视频 | 抽帧是采样，提示词层面禁止此类表述 |
