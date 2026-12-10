// 共享类型：全项目唯一的事件与账号词汇表。
// 依据 docs/decisions.md D2：接收账号（receivedBy）与发送账号（sendAs）必须分开。

export type AccountRole = 'owner' | 'avatar'

export type EventSource = 'ws' | 'dom' | 'poll' | 'manual' | 'notify'

export type EventType =
  | 'dm.received'
  | 'group.received'
  | 'group.mention'
  | 'comment.created'
  | 'comment.replied'
  | 'avatar.mention'
  | 'owner.mention'
  | 'owner.comment.replied'
  | 'owner.work.published'
  | 'channel.lost'
  | 'channel.restored'

export type ActorRelation = 'owner' | 'trusted' | 'friend' | 'member' | 'stranger' | 'self'

export type RunMode = 'disabled' | 'observe' | 'draft' | 'approval' | 'auto'

export type Confidence = 'high' | 'low'

export interface MediaRef {
  kind: 'image' | 'video' | 'audio' | 'file'
  /** 图文/混排合集中的 1-based 序号 */
  index?: number
  /** 图文/混排合集单项细类：静图 / 实况图 / 内嵌视频片段 */
  itemKind?: 'image' | 'live_photo' | 'video_clip'
  url?: string
  localPath?: string
  /** 视频/音频/内嵌片段时长（秒） */
  durationSeconds?: number
  /** 图文合集里的实况图或混排短视频 */
  isLivePhoto?: boolean
  liveVideoUrl?: string
}

export interface InboundAttachment {
  kind: 'image' | 'emoji' | 'voice' | 'video' | 'video-card' | 'file'
  url?: string
  mime?: string
  width?: number
  height?: number
  label?: string
  workId?: string
  /** 图集分享指定单张图时的 1-based 序号 */
  imageIndex?: number
  skey?: string
  encrypted?: boolean
  isLivePhoto?: boolean
  liveVideoUrl?: string
  stickerMeta?: Record<string, unknown>
}

export interface OutboundMedia {
  kind: 'image' | 'sticker' | 'video' | 'file' | 'share_aweme'
  filePath?: string
  base64?: string
  mime?: string
  filename?: string
  gif?: boolean
  stickerId?: string
  stickerMeta?: Record<string, unknown>
  workId?: string
}

export interface ChannelEvent {
  id: string
  type: EventType
  at: number

  /** 用哪个账号的登录态读到的 */
  receivedBy: AccountRole
  /** 用哪个账号执行（当前恒为 'avatar'） */
  sendAs: AccountRole

  actorId?: string
  actorRelation?: ActorRelation
  /** 这条内容里被 @ 的稳定 uid 列表 */
  mentionedUserIds?: string[]
  actorName?: string

  workId?: string
  workAuthorId?: string
  threadId?: string
  commentId?: string
  parentCommentId?: string
  replyTargetId?: string
  groupId?: string
  conversationId?: string

  /** 平台内序号（私信/群聊有则填，用于精确去重） */
  seq?: string

  text?: string
  media?: MediaRef[]
  attachments?: InboundAttachment[]
  source: EventSource
  confidence: Confidence
  /** 定位依据：notify-ids | page-query | text-match */
  locator?: string
}

export type SendStatus = 'confirmed' | 'failed' | 'uncertain' | 'partial'

export interface SendReceipt {
  status: SendStatus
  messageId?: string
  code?: string
  at: number
}

/** 发送目标：公开回复必须带作品+评论；私信带会话；群聊带群 ID */
export type SendTarget =
  | { kind: 'dm'; conversationId: string; replyToMessageId?: string }
  | { kind: 'group'; groupId: string; replyToMessageId?: string }
  | { kind: 'comment'; workId: string; commentId: string }

export interface Outbound {
  target: SendTarget
  content: string
  media?: OutboundMedia
}

export interface TriggerDecision {
  allow: boolean
  /** record = 只记录不回复（observe）；reply = 进入回复流程 */
  intent: 'record' | 'reply'
  reason: string
}

export interface ReplyDecision {
  action: 'auto' | 'draft' | 'approval' | 'drop'
  reason: string
}

export interface DeliveryDecision {
  allow: boolean
  reason: string
}

export interface AuditEntry {
  at: number
  eventId?: string
  taskId?: string
  stage: 'normalize' | 'dedupe' | 'trigger' | 'route' | 'reply' | 'delivery' | 'send' | 'recovery' | 'retry'
  decision: string
  reason?: string
  detail?: Record<string, unknown>
}
