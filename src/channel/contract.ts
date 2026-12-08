import type { AccountRole, ChannelEvent, MediaRef, Outbound, SendReceipt, EventSource } from '../types.ts'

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
  durationSeconds?: number
  desc?: string
  isImages?: boolean
}

export interface CommentNode {
  commentId: string
  authorId: string
  authorName?: string
  text: string
  at?: number
  replyCount?: number
  replies?: CommentNode[]
  mentionIds?: string[]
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
}

/**
 * 通道契约：上层只依赖这里。
 * 推送 / DOM / 轮询三种来源对上层透明（决策 D1）。
 */
export interface DouyinChannel {
  readonly role: AccountRole
  readonly readOnly: boolean

  status(): Promise<ChannelStatus>

  /** 只读能力 */
  listComments(input: { workId: string; cursor?: string; limit?: number }): Promise<CommentPage>
  readThread(input: { workId: string; commentId: string }): Promise<CommentNode[]>
  getWork(input: { workId: string }): Promise<WorkMeta>
  fetchMedia(input: { workId: string }): Promise<MediaRef[]>
  extractFrames(input: { workId: string; seconds?: number[]; fps?: number }): Promise<Frame[]>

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
