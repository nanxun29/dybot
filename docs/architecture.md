# 架构设计 v0.2（依据 [decisions.md](./decisions.md) 修订）

> 相对 v0.1 的结构性变化：**双账号同时在线**、**五个感知器**、**接收账号与发送账号分离**、**媒体走 DSH 原生多模态**、**群聊纳入本期**。
> 不变的三条硬约束：Agent 有自主工具选择权；发送是确定性闸门；媒体证据不可伪造。

---

## 1. 双账号是架构的一等公民

```
                    ┌──────────────── Browser (两个独立 Profile) ────────────────┐
                    │  Profile A: douyin-owner      Profile B: douyin-avatar    │
                    │  ┌───────────────────────┐   ┌──────────────────────────┐ │
                    │  │ Owner 会话（只读）      │   │ Avatar 会话（读写）       │ │
                    │  │ · 通知面板             │   │ · 通知面板               │ │
                    │  │ · 自己作品页/评论区     │   │ · 私信 / 群聊            │ │
                    │  │ · 作品/评论上下文       │   │ · 评论区 @ / 回复        │ │
                    │  └───────────┬───────────┘   └────────────┬─────────────┘ │
                    └──────────────┼────────────────────────────┼───────────────┘
                                   │ 只读                        │ 读写
                    ┌──────────────▼────────────────────────────▼───────────────┐
                    │ Channel 层：两个 DouyinChannel 实例（共享同一契约）          │
                    │  ownerChannel: readOnly=true（写方法直接 throw）            │
                    │  avatarChannel: 全能力                                      │
                    └──────────────┬────────────────────────────────────────────┘
                                   ▼
                    ┌──────────────────────────────────────────────────────────┐
                    │ Event Bus（单一）                                          │
                    │  5 个 Watcher 产出事件 → normalize → dedupe → 持久化队列     │
                    └──────────────┬──────────────────────────────────────────┘
                                   ▼
                    Policy(trigger) → Router(SessionKey) → Scheduler → DSH Agent Loop
                                   ▼
                    Policy(reply) → Policy(delivery) → avatarChannel.send*()
                                   ▼
                    Ledger / Memory / Audit
```

**关键点**：两个 Profile 不等于两套运行时。Agent、人格、记忆、Session、调度全部只有一份。

---

## 2. 五个感知器（逻辑职责，共享一套基础设施）

| Watcher | 用哪个账号读 | 产出事件 | 首选来源 | 兜底 |
|---|---|---|---|---|
| `OwnerNotificationWatcher` | Owner | `owner.mention`、`owner.comment.replied`、`owner.work.commented` | 通知面板（**含作品/评论 ID 时最省**） | 页面补充查询 |
| `OwnerCreatorWatcher` | Owner | `owner.work.published`、`comment.created`（主人作品下） | 作品列表 + 评论列表增量 | 通知 |
| `AvatarNotificationWatcher` | Avatar | `avatar.mention`、`comment.replied` | 通知面板 | — |
| `AvatarDMWatcher` | Avatar | `dm.received`（含群聊会话） | 被动 WS 监听 → DOM → 轮询 | 会话列表预览 |
| `AvatarGroupWatcher` | Avatar | `group.received`、`group.mention` | 群会话读 | 轮询 |

五者共用：`EventBus` / `dedupe` 表 / `Scheduler` / `SessionRouter` / `memory` / `persona`。
**不共用**：浏览器页面上下文（Owner 与 Avatar 各自独立，互不导航）。

### 2.1 被动监听的实现位置

```
channel/browser/
├── page-context.ts      # 注入到页面：包装 WebSocket / 监听既有连接 / MutationObserver
├── ws-observer.ts       # 帧匹配 + 结构化解析（不新建连接、不改协议、不触碰鉴权）
├── dom-reader.ts        # 具名读取方法
└── selectors.ts         # 唯一允许出现 CSS 选择器的地方
```

**禁止**：上层业务代码出现选择器、出现 `page.click('...')`。全部经 `DomReader` 具名方法。

---

## 3. 事件模型（接收账号 ≠ 发送账号）

```ts
export type AccountRole = 'owner' | 'avatar'
export type EventSource = 'ws' | 'dom' | 'poll' | 'manual' | 'notify'

export interface ChannelEvent {
  id: string                      // 稳定去重键
  type: EventType
  at: number

  /** 这条事件是用哪个账号的登录态读到的 */
  receivedBy: AccountRole
  /** 最终用哪个账号执行（当前恒为 'avatar'，Owner 只读） */
  sendAs: AccountRole

  /** 触发者（人） */
  actorId?: string
  actorRelation?: 'owner' | 'trusted' | 'member' | 'stranger' | 'self'

  /** 上下文定位 */
  workId?: string
  workAuthorId?: string
  threadId?: string
  commentId?: string
  parentCommentId?: string
  replyTargetId?: string
  groupId?: string

  /** 内容与证据 */
  text?: string
  media?: MediaRef[]
  source: EventSource

  /** 定位可信度：low 一律不发公开回复 */
  confidence: 'high' | 'low'
  /** 定位依据，写审计用：'notify-ids' | 'page-query' | 'text-match' */
  locator?: string
}
```

**为什么 `receivedBy` 与 `sendAs` 必须分开存**：Owner 通知里的 `actorId` 是评论者，`receivedBy='owner'`，但要回这条评论必须用 Avatar 去发。把两者合成一个 `accountId` 字段，会在「跨账号回复」时写出把 Owner 当发送者的错误代码——这是本项目最容易埋的雷。

**Owner 只读的代码级保证**：`ownerChannel` 的 `send*` 方法直接抛 `E_OWNER_READONLY`，不依赖配置。配置里也没有对应开关。

---

## 4. 事件流水线

```
① Watcher → 原始观测（含 receivedBy / source）
② normalize() → ChannelEvent（补 relation / confidence / locator / sendAs）
③ ledger.append()  ── UNIQUE(dedupe_key)，跨来源去重
④ policy.trigger() → allow | deny(reason) | defer
⑤ router.session() → SessionKey
⑥ scheduler.enqueue(SessionKey, task)  ── 同会话串行、跨会话限并发
⑦ DSH Agent Loop（工具回查评论/取帧/查记忆）
⑧ policy.reply()  → auto | draft | approval | drop
⑨ policy.delivery() → 现读配置 + 急停 + 配额 + 目标复检
⑩ avatarChannel.send*() → SendReceipt
⑪ ledger + memory + audit
```

### 4.1 跨来源去重（双账号带来的新问题）

同一件事会被两条路径看到：Owner 通知说「有人评论了你的作品」，Avatar 轮询也说「这条评论是新的」。**必须归一成一条**。

去重键（按优先级依次尝试）：

```
1. comment:{commentId}                       ← 有 ID 时唯一
2. work:{workId}:thread:{threadId}:actor:{actorId}:bucket:{5min}
3. dm:{conversationId}:seq:{seq}             ← 有 seq 时唯一
4. dm:{conversationId}:text-hash:{hash}:bucket:{2min}
```

命中任一键即视为同一事件，**但保留两条来源记录**（`event_sources` 表），因为「通知先到、页面后补全 ID」是常态：先入库的可能是低质量版本，后来的要能**补全字段**而不是新建一条。

```sql
-- 事件补全时只填可空字段，不覆盖已有非空值
UPDATE events SET work_id = COALESCE(work_id, ?), comment_id = COALESCE(comment_id, ?) ...
```

### 4.2 三层幂等

| 层 | 键 | 表 | 解决 |
|---|---|---|---|
| 事件 | `dedupe_key` | `events` | 双账号/多来源重复 |
| 任务 | `event_id + reply_target_id` | `tasks` | 多触发规则命中（验收 #8） |
| 发送 | `operation_id` | `sends` | 重试/重启重复发送（验收 #21） |

`uncertain` 不自动重发：先查目标是否已有该内容，查不到进人工队列。

---

## 5. Session Key（含群聊与跨账号）

```
owner:{ownerUid}                                主人管理会话（Owner Agent）
dy:{avatarUid}:dm:{contactUid}                  私信
dy:{avatarUid}:group:{groupId}                  群聊
dy:{avatarUid}:work:{workId}:thread:{threadId}  评论线程
dy:{avatarUid}:work:{workId}                    作品级共享上下文（承载视频摘要）
dy:{ownerUid}:work:{workId}                     Owner 视角的作品上下文（只读，供 CreatorWatch）
```

隔离规则（检索层强制，不靠提示词）：

| 读什么 | 私信会话 | 群会话 | 公开评论会话 | Owner 作品会话 |
|---|---|---|---|---|
| 联系人私信记忆 | ✅ 仅本人 | ❌ | ❌ | ❌ |
| 群公开记忆 | ❌ | ✅ 仅本群 | ❌ | ❌ |
| 作品视频缓存 | ✅ | ✅ | ✅ | ✅ |
| 主人专属记忆 | ✅（仅主人私信） | ❌ | ❌ | ✅ |

---

## 6. Agent 侧

### 6.1 三类 Agent（preset 隔离，不写权限系统）

| preset | 挂给谁 | 工具 |
|---|---|---|
| `douyin-owner` | 主人管理会话 | 管理工具（改配置/审批/接管）+ 只读感知；**无任何发送工具** |
| `douyin-social` | 私信/群/评论会话 | `douyin_*` 感知 + `social_*` 表达（受闸门）+ `memory_*`；**零本地工具** |
| `douyin-subagent` | 内部派活 | 本机只读工具，无人格 |

### 6.2 工具清单

| 工具 | 说明 |
|---|---|
| `douyin_read_comments(workId, cursor)` | 读评论列表 |
| `douyin_read_thread(commentId)` | 读楼中楼 |
| `douyin_frame_at(workId, seconds)` | 指定时间点取帧 |
| `douyin_watch_work(workId, {frames})` | 关键帧摘要（渐进） |
| `douyin_transcribe(workId)` | ASR（可用时；不可用返回 `unavailable`） |
| `social_draft(threadId, text)` | 写草稿（不发送） |
| `social_send(taskId)` | 请求发送（仍过 delivery 闸门） |
| `social_end(reason)` | 主动结束对话 |
| `memory_recall(query)` / `memory_remember(fact)` | 记忆存取（按 scope） |

---

## 7. 媒体管线（D3）

```
workId
  └─► 元数据（标题/作者/时长/图集标记）
        └─► 是否需要画面？ ── 否 → 只用元数据（回答里标「未获取画面」）
              │是
              ▼
        ffmpeg 抽帧（可配：fps / 数量 / 分辨率 / 间隔）
              ▼
        压缩（长边默认 1024，JPEG q=80，单帧 ≤ 1.5MB）
              ▼
        保留时间戳（frame: {seconds, sourceHash}）
              ▼
        DSH 多模态输入（UserMessage 的 image 块，非 base64 文本）
              ▼
        DeepSeek Flash（视觉）→ 画面时间线（每条结论挂帧索引）
              ▼
        可选：ASR 对齐时间轴 / 视觉模型直接 OCR
              ▼
        video_cache(work_id, media_version, model_version)
```

**不变量**：交给模型的每一句「画面里有什么」必须能回溯到某个 `frame.seconds`。没有帧 → 不许说。

---

## 8. 群聊（D6）

```
group session: dy:{avatar}:group:{groupId}
  ├─ 成员身份：群成员列表取稳定 uid + 群内角色
  ├─ @ 判定：消息 mentions 含 avatarUid；或引用了我方消息
  ├─ 上下文：最近 N 条（默认 30）+ 被引用消息
  ├─ 视频分享：群内分享卡片 → workId → 媒体管线
  └─ 隔离：群记忆 scope='group:{groupId}'；成员私信记忆在此 scope 不可见
```

群聊默认：**仅被 @ 或引用我方消息**才触发；「自主参与讨论」默认关闭，开启后仍受每群每小时上限与连续轮数上限约束。

---

## 9. 并发与资源

| 粒度 | 策略 | 理由 |
|---|---|---|
| 同 SessionKey | 严格串行 | 同一联系人连发不能并发回 |
| 跨 SessionKey | 全局 2 并发，按优先级 | 浏览器能力有限 |
| 浏览器页面 | **按账号、按角色各一把单飞锁**（owner.notify / avatar.dm / avatar.feed / avatar.group） | 锁必须带账号前缀，否则双账号会互相阻塞 |
| 媒体分析 | 独立池 1 并发 | ffmpeg 重 |
| 通知面板读取 | 全局串行 + 最小间隔 15s | V15：双 Profile 避免互相干扰 |

---

## 10. 失败与恢复

| 故障 | 检测 | 动作 |
|---|---|---|
| 某账号登录失效 | 页面探针 + 错误码 | 该账号 watcher 全停；Avatar 失效 → 停止一切发送；Owner 失效 → 降级为「仅 Avatar 感知」并告警 |
| 浏览器断开 | CDP ping | 指数退避重连；恢复后按游标补查 |
| 被动 WS 断流 | 心跳静默超时 | 降级 DOM → 轮询，`source` 随之变化，UI 显示当前来源 |
| 进程重启 | 启动读 ledger | 恢复未完成任务；`uncertain` 发送进人工队列 |
| 视觉模型不可用 | 调用失败 | 降为元数据级；`requireVideoUnderstanding` 场景不回复 |

**双账号特有**：任一账号失效**不牵连另一账号**。这是两个独立 Profile 的主要收益，实现时必须保住（不要图省事用一个浏览器挂两个 page）。

---

## 11. 明确不做

自动发布作品、自动点赞/关注、养号、批量营销；绕过验证码/风控；把 Owner 变成可发送账号；为两个账号各建一套 Agent。
