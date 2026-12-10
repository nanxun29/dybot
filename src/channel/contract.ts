import type { AccountRole, ChannelEvent, InboundAttachment, MediaRef, Outbound, SendReceipt, EventSource } from '../types.ts'

export interface ChannelStatus {
  role: AccountRole
  loggedIn: boolean
  browser: 'up' | 'down' | 'unknown'
  transport: 'local-cdp' | 'ssh-exec' | 'remote-cdp' | 'mock'
  passiveListening: boolean
  /** 当前事件来源（被动监听失效时会降级） */
  eventSource: EventSource
  note?: string
}

export interface WorkMeta {
  workId: string
  title?: string
  authorId?: string
  authorName?: string
  authorSecUid?: string
  durationSeconds?: number
  desc?: string
  isImages?: boolean
  isImageAlbum?: boolean
  imageCount?: number
  videoClipCount?: number
  livePhotoCount?: number
  staticImageCount?: number
  diggCount?: number
  commentCount?: number
  createTime?: number
}

export interface UserProfile {
  uid: string
  secUid: string
  nickname?: string
  uniqueId?: string
  signature?: string
  ipLocation?: string
  followerCount?: number
  followingCount?: number
  totalFavorited?: number
  awemeCount?: number
  favoritingCount?: number
  showFavoriteList?: boolean
  candidates?: Array<{
    uid: string
    secUid: string
    nickname?: string
    uniqueId?: string
    followerCount?: number
  }>
}

export interface CommentNode {
  commentId: string
  authorId: string
  authorName?: string
  text: string
  at?: number
  replyCount?: number
  replies?: CommentNode[]
  /** 已知回复过该评论楼的作者 UID 列表（用于 skipOwnerReplied / skipAvatarReplied） */
  repliedAuthorIds?: string[]
  mentionIds?: string[]
  attachments?: InboundAttachment[]
  diggCount?: number
  isPinned?: boolean
  isAuthorDigged?: boolean
  labelText?: string
  isMutualFriend?: boolean
}

export interface CommentPage {
  workId: string
  items: CommentNode[]
  cursor?: string
  hasMore: boolean
}

export interface Frame {
  seconds: number
  localPath: string
  bytes: number
  /** 图文/混排合集中的 1-based 项序号 */
  itemIndex?: number
  /** 图文/混排合集项类型 */
  itemKind?: 'image' | 'live_photo' | 'video_clip'
  /** 所属合集总项数 */
  totalItems?: number
  /** 单段内嵌视频时长（秒） */
  durationSeconds?: number
  /** 是否直接从合集内嵌视频流中抽帧（而非静态封面） */
  fromEmbeddedVideo?: boolean
}

/** 会话行（私信与群共用；isGroup 决定归属哪个 watcher） */
export interface ConversationRow {
  conversationId: string
  name?: string
  isGroup: boolean
  unread?: number
  /** 侧边栏最新一条服务端消息 ID（用于增量跳过未变化会话） */
  lastMessageId?: string
  /** 侧边栏最新一条消息发送者 UID（自己刚发的直接跳过打开） */
  lastSenderId?: string
}

export interface ChatMessage {
  seq?: string
  at?: number
  senderId?: string
  senderName?: string
  text: string
  mentionedUserIds?: string[]
  /** 引用/回复的消息 seq */
  quoteSeq?: string
  mediaKind?: 'image' | 'video-card' | 'voice' | 'emoji'
  attachments?: InboundAttachment[]
}

/** 互动通知（来自「通知」面板，只有本账号视角能看到的事件） */
export interface NotificationRow {
  kind: 'mention' | 'comment_reply' | 'work_comment' | 'like' | 'follow'
  at?: number
  actorId?: string
  actorName?: string
  workId?: string
  workAuthorId?: string
  commentId?: string
  parentCommentId?: string
  text?: string
  mentionIds?: string[]
  attachments?: InboundAttachment[]
  isMutualFriend?: boolean
  /** 通知里是否真的带了可定位的 ID（决定 confidence） */
  hasLocator: boolean
}

/**
 * 通道契约：上层只依赖这里。
 * 推送 / DOM / 轮询三种来源对上层透明（决策 D1）。
 */
export interface UpstreamChannelApi {
  readonly methods: readonly string[]
  readonly commands: readonly string[]
  invoke(method: string, args?: Record<string, unknown>): Promise<unknown>
}

export interface CommentContextResult {
  parentComment?: CommentNode
  targetComment?: CommentNode
  replies?: CommentNode[]
}

export interface DownloadedWorkMedia {
  kind: 'image' | 'video'
  localPath: string
  mime: string
  bytes: number
  label?: string
}

export interface DouyinChannel {
  readonly backend?: 'upstream' | 'legacy' | 'spider'
  readonly upstream?: UpstreamChannelApi
  readonly role: AccountRole
  readonly readOnly: boolean

  status(): Promise<ChannelStatus>

  /** 只读能力 */
  listComments(input: { workId: string; cursor?: string; limit?: number }): Promise<CommentPage>
  readThread(input: { workId: string; commentId: string }): Promise<CommentNode[]>
  /** 通过 insert_ids 反查某条评论所属的一级父评论（含父评论配图/Live 图与子回复） */
  getCommentContext?(input: { workId: string; commentId: string }): Promise<CommentContextResult>
  /** 按需下载当前作品原视频（.mp4）或图集/实况图指定项（静图或实况 MP4）供私信发送 */
  downloadWorkMedia?(input: {
    workId: string
    imageIndices?: number[]
    sendVideo?: boolean
    preferLiveVideo?: boolean
    maxVideoBytes?: number
  }): Promise<DownloadedWorkMedia[]>
  getWork(input: { workId: string }): Promise<WorkMeta>
  getUserProfile?(input: { secUid?: string; userUrl?: string; query?: string }): Promise<UserProfile>
  listUserWorks?(input?: { uid?: string; secUid?: string; userUrl?: string; query?: string; cursor?: string; limit?: number }): Promise<WorkMeta[]>
  listSelfLikes?(input?: { limit?: number; cursor?: string; keyword?: string }): Promise<{
    items: WorkMeta[]
    hasMore: boolean
    nextCursor?: string
    scanned?: number
  }>
  fetchMedia(input: { workId: string }): Promise<MediaRef[]>
  fetchAttachmentBytes?(input: { url: string; skey?: string }): Promise<
    { ok: true; data: Buffer; mediaType: string } | { ok: false; encrypted?: boolean; reason: string }
  >
  extractFrames(input: {
    workId: string
    seconds?: number[]
    imageIndices?: number[]
    inspectEmbeddedVideo?: boolean
    fps?: number
    maxEdge?: number
  }): Promise<Frame[]>
  /** 提取指定视频作品（或混排合集第 imageIndex 项内嵌视频）的 16k 单声道 WAV 音轨 */
  extractAudioFile?(input: {
    workId: string
    imageIndex?: number
    outputPath: string
    maxSeconds?: number
  }): Promise<{ ok: true; audioPath: string } | { ok: false; reason: string }>
  /** 当前账号的互关好友 UID 列表（用于准确区分互关好友与陌生人） */
  listMutualFriends?(input?: { refresh?: boolean }): Promise<string[]>

  /** 会话与通知（Watcher 轮询的数据源：没有这些，轮询就是空转） */
  listConversations(input?: { limit?: number }): Promise<ConversationRow[]>
  readMessages(input: { conversationId: string; limit?: number }): Promise<ChatMessage[]>
  listNotifications(input?: { limit?: number }): Promise<NotificationRow[]>
  /** 切到指定会话（发私信/群消息前必须切） */
  openConversation(conversationId: string): Promise<void>

  /** 写能力：Owner 通道必须抛 E_OWNER_READONLY */
  send(out: Outbound, operationId: string): Promise<SendReceipt>

  /** 事件订阅（由 watcher 驱动；mock 下由测试直接投递） */
  subscribe(handler: (e: ChannelEvent) => void): () => void
}

export class OwnerReadOnlyError extends Error {
  readonly code = 'E_OWNER_READONLY'
  constructor() {
    super('主人账号为只读通道，禁止任何发送（决策 D2）')
    this.name = 'OwnerReadOnlyError'
  }
}

export class NotSupportedError extends Error {
  readonly code = 'E_NOT_SUPPORTED'
  constructor(what: string) {
    super(`当前通道不支持：${what}`)
    this.name = 'NotSupportedError'
  }
}
