import type { AccountRole, RunMode } from '../types.ts'

export const SCHEMA_VERSION = 2

export type FeatureMode = RunMode | 'inherit'
export type ListAccessMode = 'auto' | 'all' | 'whitelist' | 'blacklist'

export interface AccountConfig {
  uid: string
  nickname: string
  profile: string
  channel: 'browser' | 'sdk'
  /** 仅 owner 有意义：恒为只读 */
  readOnly?: boolean
}

export interface TrustedUser {
  uid: string
  level: 'admin' | 'trusted'
  note?: string
}

export interface Limits {
  maxSendsPerDay: number
  minIntervalMs: number
  maxConcurrentSessions: number
  /** 明确失败任务的最大自动重试次数（0 = 关闭自动重试；uncertain 永不自动重试） */
  maxTaskRetries?: number
  /** 失败重试初始退避（毫秒，默认 30000） */
  retryBaseMs?: number
  /** 失败重试最大退避上限（毫秒，默认 600000） */
  retryMaxMs?: number
}

export interface PrivateMessageFeature {
  enabled: boolean
  mode: FeatureMode
  /** 显式名单策略：all=全部允许，whitelist=仅白名单，blacklist=仅黑名单不可用，auto=兼容旧逻辑 */
  listMode?: ListAccessMode
  allowStrangers: boolean
  allowOwner: boolean
  whitelist: string[]
  blacklist: string[]
  mergeWindowMs: number
  cooldownMs: number
  maxRepliesPerContactPerHour: number
  understandImages: boolean
  understandVideos: boolean
}

export interface GroupFeature {
  enabled: boolean
  mode: FeatureMode
  /** 显式名单策略：all=全部允许，whitelist=仅白名单，blacklist=仅黑名单不可用，auto=兼容旧逻辑 */
  listMode?: ListAccessMode
  mentionOnly: boolean
  whitelist: string[]
  blacklist: string[]
  perGroup: Record<string, Partial<GroupFeature>>
  maxRepliesPerGroupPerHour: number
  maxConversationTurns: number
  proactiveDiscussion: boolean
  understandSharedVideo: boolean
}

/** 单条触发规则的完整开关集（§11 要求每条规则独立配置） */
export interface TriggerRule {
  enabled: boolean
  mode: FeatureMode
  approvalRequired: boolean
  requireVideoUnderstanding: boolean
  mediaPolicy: 'inherit' | 'disabled' | 'metadata' | 'keyframes' | 'detailed'
  memoryPolicy: 'inherit' | 'off' | 'contact' | 'public'
  allowedUsers: string[]
  deniedUsers: string[]
  workWhitelist: string[]
  workBlacklist: string[]
  authorWhitelist: string[]
  authorBlacklist: string[]
  cooldownMs: number
  maxPerHour: number
  maxTurns: number
  skipOwnerReplied: boolean
  skipAvatarReplied: boolean
  /** 只处理这个小时数内的评论；0 = 不限 */
  commentMaxAgeHours: number
  model: string
}

export type TriggerCondition =
  | 'ownerMentionsAvatar'
  | 'anyoneMentionsAvatar'
  | 'anyoneMentionsOwner'
  | 'replyToAvatarComment'
  | 'replyToOwnerComment'
  | 'newComment'
  | 'questionComment'
  | 'ownerTask'

export type TriggerMatrix = Record<TriggerCondition, TriggerRule>

export const TRIGGER_CONDITIONS: TriggerCondition[] = [
  'ownerMentionsAvatar',
  'anyoneMentionsAvatar',
  'anyoneMentionsOwner',
  'replyToAvatarComment',
  'replyToOwnerComment',
  'newComment',
  'questionComment',
  'ownerTask',
]

export function defaultRule(over: Partial<TriggerRule> = {}): TriggerRule {
  return {
    enabled: false,
    mode: 'inherit',
    approvalRequired: false,
    requireVideoUnderstanding: false,
    mediaPolicy: 'inherit',
    memoryPolicy: 'inherit',
    allowedUsers: [],
    deniedUsers: [],
    workWhitelist: [],
    workBlacklist: [],
    authorWhitelist: [],
    authorBlacklist: [],
    cooldownMs: 0,
    maxPerHour: 0,
    maxTurns: 3,
    skipOwnerReplied: false,
    skipAvatarReplied: false,
    commentMaxAgeHours: 0,
    model: '',
    ...over,
  }
}

/** 主人作品 / 其他作者作品：两套完全独立的矩阵 */
export function defaultOwnerWorksMatrix(): TriggerMatrix {
  return {
    ownerMentionsAvatar: defaultRule({ enabled: true, mode: 'inherit' }),
    anyoneMentionsAvatar: defaultRule({ enabled: false, mode: 'draft', approvalRequired: true }),
    anyoneMentionsOwner: defaultRule({ enabled: false, mode: 'inherit', approvalRequired: true }),
    replyToAvatarComment: defaultRule({ enabled: false, mode: 'inherit' }),
    replyToOwnerComment: defaultRule({ enabled: false, mode: 'inherit', approvalRequired: true }),
    newComment: defaultRule({ enabled: false, mode: 'draft' }),
    questionComment: defaultRule({ enabled: false, mode: 'draft' }),
    ownerTask: defaultRule({ enabled: true, mode: 'inherit' }),
  }
}

export function defaultOtherWorksMatrix(): TriggerMatrix {
  return {
    ownerMentionsAvatar: defaultRule({ enabled: true, mode: 'inherit' }),
    anyoneMentionsAvatar: defaultRule({ enabled: false, mode: 'approval' }),
    anyoneMentionsOwner: defaultRule({ enabled: false, mode: 'approval', approvalRequired: true }),
    replyToAvatarComment: defaultRule({ enabled: false, mode: 'draft' }),
    replyToOwnerComment: defaultRule({ enabled: false, mode: 'approval' }),
    newComment: defaultRule({ enabled: false, mode: 'disabled' }),
    questionComment: defaultRule({ enabled: false, mode: 'approval' }),
    ownerTask: defaultRule({ enabled: true, mode: 'inherit' }),
  }
}

export interface TriggersFeature {
  /** 主人作品下的规则矩阵 */
  ownerWorks: TriggerMatrix
  /** 其他作者作品下的规则矩阵 */
  otherWorks: TriggerMatrix
  scopes: { ownerWorks: boolean; otherWorks: boolean }
  /** 是否允许非互关陌生人触发评论回复（关闭后仅响应主人、信任名单及小号互关好友） */
  allowStrangers?: boolean
  /** 是否自动将作品精选热评（5~6 条）注入上下文作为语境与玩梗参考 */
  includeHotComments?: boolean
  /** 是否允许主人/信任用户/互关好友在评论区委托私信发送当前作品图集原图或视频帧 */
  allowFriendWorkMediaDm?: boolean
  requireVideoUnderstanding: boolean
  replyTarget: 'triggering_comment' | 'original_question' | 'thread_root' | 'owner_specified' | 'agent_choice'
  maxRepliesPerWorkPerHour: number
}

export interface CreatorWatchFeature {
  enabled: boolean
  mode: FeatureMode
  trigger: 'mention_only' | 'owner_requested' | 'question_only' | 'selected' | 'all'
  scope: 'all' | 'latest' | 'ids' | 'window'
  latestCount: number
  windowDays: number
  workIds: string[]
  workWhitelist: string[]
  workBlacklist: string[]
  /** 完全屏蔽主账号本人发的评论（含主账号显式 @ 机器人的评论） */
  blockOwnerComments?: boolean
  skipOwnerReplied: boolean
  skipAvatarReplied: boolean
  requireVideoUnderstanding: boolean
  pollingIntervalSeconds: number
  maxCommentsPerPoll: number
  /** 是否优先消费 Owner 通知（决策 D5） */
  preferOwnerNotify: boolean
}

export interface OtherWorksFeature {
  enabled: boolean
  mode: FeatureMode
  ownerRequestedOnly: boolean
  respondToMentions: boolean
  allowProactiveComments: boolean
  authorWhitelist: string[]
  authorBlacklist: string[]
  maxRepliesPerWork: number
}

export interface MediaConfig {
  enabled: boolean
  strategy: 'disabled' | 'metadata' | 'on_demand' | 'keyframes' | 'detailed'
  visualUnderstanding: boolean
  imageUnderstanding: boolean
  audioTranscription: boolean
  ocr: boolean
  framesPerBatch: number
  /** 单次回合最多给模型看的帧数（上限，防止 token 爆炸） */
  maxFrames: number
  /** 按视频时长自适应采样间隔 */
  adaptiveFrameSampling: boolean
  defaultFps: number
  maxFrameEdge: number
  maxFrameBytes: number
  maxVideoDurationSeconds: number
  maxDownloadBytes: number
  cacheEnabled: boolean
  visionModel: string
  asrProvider: 'local_whisper' | 'dsh' | 'cloud' | 'none'
  ffmpegPath: string
  ffprobePath: string
}

export interface MemoryConfig {
  enabled: boolean
  contactMemory: boolean
  episodeMemory: boolean
  videoMemory: boolean
  experienceMemory: boolean
  automaticExtraction: boolean
  /** 是否允许从高赞精选评论中后台自学习热梗与拟人化表达（写入 public 记忆） */
  learnFromHotComments?: boolean
  isolateContacts: boolean
  recallLimit: number
  importanceFloor: number
  decayHalfLifeDays: number
  /** BM25 参数（Aurabot 同款思路，纯 JS 实现，不引向量库） */
  bm25: { k1: number; b: number }
  /** 自动提取的触发条件 */
  extractOn: 'turn_end' | 'manual_only'
}

export interface PolicyConfig {
  requireApprovalForSensitive: boolean
  requireApprovalForBusiness: boolean
  rejectUncertainReplyTarget: boolean
  preventDuplicateReply: boolean
  preventReplyLoop: boolean
  protectPrivateMemory: boolean
  rateLimitEnabled: boolean
  untrustedContentPolicy: 'wrap' | 'strip'
  /** 允许主人在私信聊天中直接生成/修改分身人格（绝不对陌生人/群聊/评论开放） */
  allowOwnerChatPersona?: boolean
  /** 允许 AI 自主输出 [沉默]/SKIP 放弃回复（关闭后命中触发规则的事件将强制自然回复） */
  allowSilentSkip?: boolean
  /** 允许 AI 调用 DSH 原生联网搜索与网页抓取工具（web_search / web_fetch） */
  allowWebSearch?: boolean
}

export interface DouyinConfig {
  schemaVersion: number
  accounts: {
    owner: AccountConfig
    avatar: AccountConfig
    trustedUsers: TrustedUser[]
  }
  runtime: {
    enabled: boolean
    mode: RunMode
    emergencyStop: boolean
    timezone: string
    limits: Limits
  }
  channel: {
    browser: {
      enabled: boolean
      /** 三种运行模式：本机有头 / 无头 / 远程 CDP（容器） */
      deployMode: 'headless' | 'xvfb' | 'remote-cdp'
      cdpEndpoint: string
      healthCheckIntervalMs: number
      loginLostPolicy: 'stop' | 'warn'
      /** 用 CDP 原生 Network 事件被动监听既有连接 */
      passiveListen: boolean
      restartOnCrash: boolean
    }
    mock: { enabled: boolean }
    /**
     * 非公开 web 接口（页内 fetch）。
     * 依据 §4：未经平台授权的非公开接口不得成为生产默认能力，
     * 因此默认全关；`writes` 仅用于探针诊断，**不接入发送链路**。
     */
    unofficialApi: { enabled: boolean; reads: boolean; writes: boolean }
  }
  features: {
    privateMessage: PrivateMessageFeature
    group: GroupFeature
    triggers: TriggersFeature
    creatorWatch: CreatorWatchFeature
    otherWorks: OtherWorksFeature
  }
  media: MediaConfig
  memory: MemoryConfig
  policy: PolicyConfig
  /** 关系与情绪各自独立开关（不再共用 memory.enabled） */
  relationship: { enabled: boolean; halfLifeDays: number }
  mood: { enabled: boolean; halfLifeHours: number }
  /** L3/L4 覆盖表 */
  works: WorkOverride[]
  contacts: ContactOverride[]
}

export interface WorkOverride {
  id: string
  watch?: boolean
  mode?: FeatureMode
  trigger?: CreatorWatchFeature['trigger']
  note?: string
}

export interface ContactOverride {
  uid: string
  relation?: 'trusted' | 'stranger' | 'owner'
  autoReply?: boolean
  mode?: FeatureMode
  mergeWindowMs?: number
  note?: string
}

/** 硬安全上限（L0）：只能下调，不能上调 */
export const HARD_LIMITS: Limits = Object.freeze({
  maxSendsPerDay: 500,
  minIntervalMs: 5000,
  maxConcurrentSessions: 2,
})

export const DEFAULT_CONFIG: DouyinConfig = {
  schemaVersion: SCHEMA_VERSION,
  accounts: {
    owner: { uid: '', nickname: '', profile: 'douyin-owner', channel: 'browser', readOnly: true },
    avatar: { uid: '', nickname: '', profile: 'douyin-avatar', channel: 'browser' },
    trustedUsers: [],
  },
  runtime: {
    enabled: true,
    mode: 'observe',
    emergencyStop: false,
    timezone: 'Asia/Shanghai',
    limits: { ...HARD_LIMITS, maxSendsPerDay: 100 },
  },
  channel: {
    browser: {
      enabled: true,
      // 出厂按「有头本机」：headless 需要额外验证登录/验证码行为
      deployMode: 'headless',
      cdpEndpoint: 'http://127.0.0.1:9222',
      healthCheckIntervalMs: 30000,
      loginLostPolicy: 'stop',
      passiveListen: true,
      restartOnCrash: true,
    },
    mock: { enabled: true },
    unofficialApi: { enabled: false, reads: false, writes: false },
  },
  features: {
    privateMessage: {
      enabled: true,
      mode: 'inherit',
      allowStrangers: true,
      allowOwner: true,
      whitelist: [],
      blacklist: [],
      mergeWindowMs: 8000,
      cooldownMs: 60000,
      maxRepliesPerContactPerHour: 6,
      understandImages: true,
      understandVideos: true,
    },
    group: {
      enabled: false,
      mode: 'inherit',
      mentionOnly: true,
      whitelist: [],
      blacklist: [],
      perGroup: {},
      maxRepliesPerGroupPerHour: 10,
      maxConversationTurns: 3,
      proactiveDiscussion: false,
      understandSharedVideo: true,
    },
    triggers: {
      ownerWorks: defaultOwnerWorksMatrix(),
      otherWorks: defaultOtherWorksMatrix(),
      scopes: { ownerWorks: true, otherWorks: true },
      allowStrangers: true,
      includeHotComments: true,
      allowFriendWorkMediaDm: true,
      requireVideoUnderstanding: false,
      replyTarget: 'original_question',
      maxRepliesPerWorkPerHour: 10,
    },
    creatorWatch: {
      enabled: false,
      mode: 'draft',
      trigger: 'question_only',
      scope: 'latest',
      latestCount: 10,
      windowDays: 7,
      workIds: [],
      workWhitelist: [],
      workBlacklist: [],
      skipOwnerReplied: true,
      skipAvatarReplied: true,
      requireVideoUnderstanding: true,
      pollingIntervalSeconds: 120,
      maxCommentsPerPoll: 50,
      preferOwnerNotify: true,
    },
    otherWorks: {
      enabled: true,
      mode: 'inherit',
      ownerRequestedOnly: true,
      respondToMentions: true,
      allowProactiveComments: false,
      authorWhitelist: [],
      authorBlacklist: [],
      maxRepliesPerWork: 3,
    },
  },
  media: {
    enabled: true,
    strategy: 'on_demand',
    visualUnderstanding: true,
    imageUnderstanding: true,
    audioTranscription: true,
    ocr: true,
    framesPerBatch: 4,
    maxFrames: 6,
    adaptiveFrameSampling: true,
    defaultFps: 1,
    maxFrameEdge: 1024,
    maxFrameBytes: 1_500_000,
    maxVideoDurationSeconds: 600,
    maxDownloadBytes: 300 * 1024 * 1024,
    cacheEnabled: true,
    visionModel: 'deepseek-flash',
    asrProvider: 'dsh',
    ffmpegPath: '',
    ffprobePath: '',
  },
  memory: {
    enabled: true,
    contactMemory: true,
    episodeMemory: true,
    videoMemory: true,
    experienceMemory: true,
    automaticExtraction: true,
    learnFromHotComments: true,
    isolateContacts: true,
    recallLimit: 8,
    importanceFloor: 0.4,
    decayHalfLifeDays: 30,
    bm25: { k1: 1.2, b: 0.75 },
    extractOn: 'turn_end',
  },
  policy: {
    requireApprovalForSensitive: true,
    requireApprovalForBusiness: true,
    rejectUncertainReplyTarget: true,
    preventDuplicateReply: true,
    preventReplyLoop: true,
    protectPrivateMemory: true,
    rateLimitEnabled: true,
    untrustedContentPolicy: 'wrap',
    allowSilentSkip: true,
    allowWebSearch: true,
  },
  relationship: { enabled: false, halfLifeDays: 30 },
  mood: { enabled: false, halfLifeHours: 6 },
  works: [],
  contacts: [],
}

export const ROLE_LABEL: Record<AccountRole, string> = {
  owner: '主人账号（只读）',
  avatar: '机器人账号',
}
