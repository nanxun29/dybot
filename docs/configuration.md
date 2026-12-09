# 配置规范

> 目标：**所有自动化行为都可配置**，代码里不出现「因为我觉得应该这样」的常量。
> 本文是 Schema 的权威说明；实现时以 `src/config/schema.ts` 为准，二者必须同步（有测试校验）。

---

## 1. 存放与格式

| 项 | 值 |
|---|---|
| 路径 | `<DSH_HOME>/plugins-data/dsh-aurabot-douyin/config.json` |
| 格式 | JSON（YAML 仅作为**文档与导入**格式，便于手写 review） |
| 权限 | 0600；含 API Key 时由 DSH credentials 托管，不落此文件 |
| 热更新 | 写盘 → 文件监听 → 校验 → 广播 `config` 事件；**校验失败保留旧配置并报错** |
| 版本 | `schemaVersion`（整数），启动时执行迁移链 |

---

## 2. 配置分层与优先级

从高到低，**上层无条件压制下层**（需求书 §6「低层不得绕过高层安全限制」）：

| 层 | 名称 | 谁能改 | 示例 |
|---|---|---|---|
| L0 | **硬安全上限** | 仅代码常量 + 部署 env | 单日最大发送数、最小发送间隔、禁止的 API 路径 |
| L1 | 全局运行模式 | Owner | `runtime.mode`、`runtime.emergencyStop` |
| L2 | 功能模块 | Owner | `features.mention.triggers.*` |
| L3 | 作品 / 会话级 | Owner / Admin | `works[]`、`sessions[]` 覆盖 |
| L4 | 联系人级 | Owner / Admin | `contacts[]` 策略覆盖 |
| L5 | 单次任务临时授权 | Owner（一次性，带 TTL） | 「这次允许自动回复这一条」 |

解析规则：

```
effective = deepMerge(L0, L1, L2, L3, L4)
effective = clampBy(L0, effective)        // 数值类永远取 min/max，不允许放宽
taskOverride = merge(effective, L5, { onlyFor: taskId, ttl })
if (taskOverride.wouldRelax(L0)) reject   // 临时授权也不能突破硬上限
```

**枚举型开关的合并是「取更保守」而不是「后者覆盖」**：`Auto` < `Approval` < `Draft` < `Observe` < `Disabled`。
例：全局 `Draft`、联系人级 `Auto` → 实际 `Draft`。

---

## 3. Schema

### 3.1 accounts / identity

```yaml
accounts:
  owner:                      # 主账号：只读感知（决策 D2）
    uid: ""                   # string, 纯数字, 必填
    nickname: ""              # 仅展示，绝不用于身份判断
    channel: browser
    profile: "douyin-owner"   # 独立 Profile / 独立登录态
    readOnly: true            # 恒为 true，不可配置为 false
  avatar:                     # 机器人账号：感知 + 执行
    uid: ""
    nickname: ""
    channel: browser          # 本期只有 browser（协议通道已移除）
    profile: "douyin-avatar"
  trustedUsers: []            # [{uid, level: admin|trusted, note}]
```

**两个账号同时在线**，各自独立 Profile；任一账号失效不牵连另一个。
校验：两个 `uid` 都必须为纯数字且互不相同；`trustedUsers[].uid` 不得等于 `avatar.uid`；`nickname` 变更不触发任何逻辑。

> `readOnly: false` 会被校验直接拒绝——Owner 自动发送是架构禁止项，不是配置项。

### 3.2 runtime

```yaml
runtime:
  schemaVersion: 1
  enabled: true
  mode: observe             # disabled | observe | draft | approval | auto
  emergencyStop: false      # true 时一切发送 drop
  timezone: Asia/Shanghai
  limits:                   # L0 的默认值，可下调不可上调
    maxSendsPerDay: 40
    minIntervalMs: 5000
    maxConcurrentSessions: 2
```

### 3.3 channel（本项目新增，必需）

```yaml
channel:
  browser:
    enabled: true
    transport: local-cdp     # local-cdp | ssh-exec
    cdpEndpoint: "http://127.0.0.1:9222"
    ssh:                     # transport=ssh-exec 时必填
      host: ""
      port: 2222
      keyPath: ""
      knownHostsPath: ""
    tabs:
      feed: main
      notify: notify
      dm: dm
    healthCheckIntervalMs: 30000
    loginLostPolicy: stop    # stop | warn
    passiveListen: true      # 优先监听页面既有 WebSocket（决策 D1）
    loginLostPolicy: stop
  mock:
    enabled: true            # 测试与 Dry-run 默认可用
```

**事件来源降级链**：`passiveListen` 生效时 `source='ws'`；监听不可用自动退 `dom`，再退 `poll`。当前来源会在 Dashboard 显示——**不允许在降级后仍宣称实时**。

### 3.4 features（按需求书 §5 逐项，全部带 mode 与继承）

```yaml
features:
  privateMessage:
    enabled: true
    mode: inherit            # inherit = 跟随 runtime.mode
    allowStrangers: true
    allowOwner: true
    allowGroups: false
    groupMentionOnly: true
    understandImages: true
    understandVideos: true
    enableMemory: true
    mergeWindowMs: 8000      # 连续消息合并
    cooldownMs: 60000        # 同一联系人回复冷却
    maxRepliesPerContactPerHour: 6
    whitelist: []
    blacklist: []
    perContact: {}           # uid -> 覆盖片段

  group:                       # 决策 D6：本期实现
    enabled: false
    mode: inherit
    mentionOnly: true          # 仅被 @ 或引用我方消息才触发
    whitelist: []
    blacklist: []
    perGroup: {}               # gid -> 覆盖片段
    maxRepliesPerGroupPerHour: 10
    maxConversationTurns: 3
    proactiveDiscussion: false # 自主参与讨论默认关
    understandSharedVideo: true

  mention:
    enabled: true
    mode: inherit
    triggers:
      ownerMentionsAvatar:     { enabled: true,  requireApproval: false }
      trustedUserMentionsAvatar: { enabled: false, requireApproval: true }
      anyoneMentionsAvatar:    { enabled: false, requireApproval: true }
      anyoneMentionsOwner:     { enabled: false, requireApproval: true,
                                 support: partial }   # 只读，实际由 P4 实现
    scopes:
      ownerWorks: true
      otherWorks: true
    requireVideoUnderstanding: true
    replyTarget: original_comment   # triggering_comment | original_question | thread_root | owner_specified | agent_choice
    maxRepliesPerWorkPerHour: 10

  commentReply:                # 别人回复机器人的评论
    enabled: false
    mode: inherit
    ownerOnly: false
    maxConversationTurns: 3
    stopWhenResolved: true

  creatorWatch:
    enabled: false
    mode: draft
    trigger: question_only     # mention_only | owner_requested | question_only | selected | all
    scope: latest              # all | latest | ids | window
    latestCount: 10
    windowDays: 7
    workIds: []
    workWhitelist: []
    workBlacklist: []
    skipOwnerReplied: true
    skipAvatarReplied: true
    requireVideoUnderstanding: true
    preferOwnerNotify: true    # 优先消费 Owner 通知，而不是无条件轮询
    pollingIntervalSeconds: 120
    maxCommentsPerPoll: 50

  otherWorks:
    enabled: true
    ownerRequestedOnly: true
    respondToMentions: true
    allowProactiveComments: false
    authorWhitelist: []
    authorBlacklist: []
    maxRepliesPerWork: 3

  autonomy:                    # Phase 6，全默认关
    enabled: false
    proactiveBrowsing: false
    proactiveDm: false
    proactiveComment: false
    moodEnabled: false
    relationshipEnabled: false
```

### 3.5 media

```yaml
media:
  enabled: true
  strategy: on_demand        # disabled | metadata | on_demand | keyframes | detailed
  visualUnderstanding: true
  imageUnderstanding: true
  audioTranscription: true
  ocr: true
  adaptiveFrameSampling: true
  framesPerBatch: 4          # 与参考实现一致的硬上限
  defaultFps: 1
  maxVideoDurationSeconds: 600
  maxDownloadBytes: 314572800
  cacheEnabled: true
  visionModel: ""            # provider/model
  asrProvider: local_whisper # local_whisper | mimo | minimax | none
  ffmpegPath: ""             # 空 = PATH 查找
  pythonPath: ""
  whisperModelDir: ""
```

### 3.6 memory

```yaml
memory:
  enabled: true
  contactMemory: true
  episodeMemory: true
  videoMemory: true
  experienceMemory: true
  automaticExtraction: true
  isolateContacts: true
  recallLimit: 8
  importanceFloor: 0.4
  decayHalfLifeDays: 30
  requireReviewFor: [owner_memory, persona]
```

### 3.7 policy

```yaml
policy:
  requireApprovalForSensitive: true
  requireApprovalForBusiness: true
  rejectUncertainReplyTarget: true   # confidence=low 时不发公开回复
  preventDuplicateReply: true
  preventReplyLoop: true
  protectPrivateMemory: true
  rateLimitEnabled: true
  untrustedContentPolicy: wrap      # wrap = 包 <untrusted_data> 并声明不执行
```

### 3.8 覆盖表（L3/L4）

```yaml
works:
  - id: "7300000000000000000"
    watch: true
    mode: approval
    trigger: all
    strategy: {}
contacts:
  - uid: "123456789"
    relation: trusted
    autoReply: true
    mergeWindowMs: 4000
```

---

## 4. 校验规则（实现为 `validateConfig()`，全部有单测）

| # | 规则 | 违反后果 |
|---|---|---|
| 1 | `mode` / `trigger` / `strategy` / `asrProvider` 必须是枚举值 | 拒绝加载，保留旧配置 |
| 2 | `latestCount ≥ 1`，`pollingIntervalSeconds ≥ 60` | 同上 |
| 3 | `mergeWindowMs ∈ [1000, 60000]` | 同上 |
| 4 | `limits.*` 只能 ≤ L0 常量 | 静默 clamp + 打 warn |
| 5 | `channel.browser.deployMode` 必须是 `headless` / `xvfb` / `remote-cdp` | 拒绝加载 |
| 6 | `remote-cdp` 模式必须提供 `http(s)://` 形式的 `cdpEndpoint` | 拒绝加载 |
| 7 | `media.framesPerBatch ≤ 4`、单帧 ≤ 2MB | clamp |
| 8 | 同一工作/联系人不得同时出现在白名单与黑名单 | 报错并指出冲突项 |
| 9 | `trustedUsers[].uid` 不得等于 `avatar.uid` 或重复 | 报错 |
| 10 | `persona` 相关字段不得由 L5 临时授权修改 | 拒绝 |

**「不可用功能」的校验**：若某功能在 Capability Registry 中为 `unavailable`，配置里即使 `enabled: true` 也不生效，且 UI 侧禁用开关并显示 `reason`（验收第 28 条）。

---

## 5. 迁移

```ts
// src/config/migrate.ts
type Migration = { from: number; to: number; apply(cfg: any): any }

const chain: Migration[] = [
  // { from: 1, to: 2, apply: c => ({ ...c, channel: c.channel ?? defaultChannel() }) },
]

export function migrate(raw: any): { config: Config; applied: number[] } {
  let cfg = raw, applied: number[] = []
  while (cfg.schemaVersion < CURRENT) {
    const m = chain.find(x => x.from === cfg.schemaVersion)
    if (!m) throw new Error(`缺少 ${cfg.schemaVersion} → ${CURRENT} 的迁移`)
    cfg = { ...m.apply(cfg), schemaVersion: m.to }
    applied.push(m.to)
  }
  return { config: cfg, applied }
}
```

规则：
- 迁移**只增不删**，删字段前先标记 deprecated 一个版本；
- 迁移前自动备份 `config.backup.<ts>.json`；
- 未知字段**保留**（不静默丢弃），以便回滚旧版本。

---

## 6. 热更新语义（必须明确，否则会出诡异行为）

| 变更 | 生效时机 | 在途任务 |
|---|---|---|
| `runtime.emergencyStop` | **立即** | 立即 drop（delivery 每次现读） |
| `features.*.enabled` | 下个事件 | 继续用旧快照跑完 |
| `features.*.mode` | 下个事件 | 同上 |
| `media.*` | 下次调用 | 同上 |
| `channel.*` | 需重启通道 | 先 drain 再重启 |
| `accounts.*.uid` | 需重启 | UI 二次确认 |

实现方式：配置变更时生成不可变 `ConfigSnapshot` 并广播；任务在入队时捕获快照引用。

---

## 7. 示例：出厂默认（保守）

出厂配置 = `runtime.mode: observe` + 除 `privateMessage`（observe）外全部功能 `enabled: false`。
首次启动向导强制走一遍 Dry-run 演示（Mock 通道回放 3 个事件），通过后才允许把模式改成 `auto`。

理由：需求书要求「默认不自动发送真实消息」，而用户最容易犯的错是装完就开 Auto。
