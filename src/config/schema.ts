import type { AccountRole, RunMode } from '../types.ts'

export const SCHEMA_VERSION = 1

export type FeatureMode = RunMode | 'inherit'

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
}

export interface PrivateMessageFeature {
  enabled: boolean
  mode: FeatureMode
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
  mentionOnly: boolean
  whitelist: string[]
  blacklist: string[]
  perGroup: Record<string, Partial<GroupFeature>>
  maxRepliesPerGroupPerHour: number
  maxConversationTurns: number
  proactiveDiscussion: boolean
  understandSharedVideo: boolean
}

export interface MentionTriggers {
  ownerMentionsAvatar: { enabled: boolean; mode: FeatureMode }
  trustedUserMentionsAvatar: { enabled: boolean; mode: FeatureMode }
  anyoneMentionsAvatar: { enabled: boolean; mode: FeatureMode }
  anyoneMentionsOwner: { enabled: boolean; mode: FeatureMode }
}

export interface MentionFeature {
  enabled: boolean
  mode: FeatureMode
  triggers: MentionTriggers
  scopes: { ownerWorks: boolean; otherWorks: boolean }
  requireVideoUnderstanding: boolean
  replyTarget: 'triggering_comment' | 'original_question' | 'thread_root' | 'owner_specified' | 'agent_choice'
  maxRepliesPerWorkPerHour: number
}

export interface CommentReplyFeature {
  enabled: boolean
  mode: FeatureMode
  ownerOnly: boolean
  maxConversationTurns: number
  stopWhenResolved: boolean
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
  }
  features: {
    privateMessage: PrivateMessageFeature
    group: GroupFeature
    mention: MentionFeature
    commentReply: CommentReplyFeature
    creatorWatch: CreatorWatchFeature
    otherWorks: OtherWorksFeature
  }
  media: MediaConfig
  memory: MemoryConfig
  policy: PolicyConfig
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
  maxSendsPerDay: 40,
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
    limits: { ...HARD_LIMITS },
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
    mention: {
      enabled: true,
      mode: 'inherit',
      triggers: {
        ownerMentionsAvatar: { enabled: true, mode: 'inherit' },
        trustedUserMentionsAvatar: { enabled: false, mode: 'approval' },
        anyoneMentionsAvatar: { enabled: false, mode: 'draft' },
        anyoneMentionsOwner: { enabled: false, mode: 'inherit' },
      },
      scopes: { ownerWorks: true, otherWorks: true },
      requireVideoUnderstanding: true,
      replyTarget: 'original_question',
      maxRepliesPerWorkPerHour: 10,
    },
    commentReply: {
      enabled: false,
      mode: 'inherit',
      ownerOnly: false,
      maxConversationTurns: 3,
      stopWhenResolved: true,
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
  },
  works: [],
  contacts: [],
}

export const ROLE_LABEL: Record<AccountRole, string> = {
  owner: '主人账号（只读）',
  avatar: '机器人账号',
}
