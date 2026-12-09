import type { AccountRole, ChannelEvent, EventType, InboundAttachment } from '../types.ts'
import type { ChatMessage, DouyinChannel } from '../channel/contract.ts'
import type { CreatorWatchFeature } from '../config/schema.ts'
import type { Pipeline } from './pipeline.ts'
import { classifyMention, mentionTypeOf } from './mention.ts'
import type { CursorStore } from '../store/repos.ts'

/**
 * 五个逻辑感知器（decisions D2/补充）：不是五个进程，只是五个映射器。
 * 每个 watcher 只做两件事：定 receivedBy、把原始观测映射成 ChannelEvent。
 * 去重、路由、调度、发送全部交给 Pipeline——它们不各自为政。
 */
export interface RawObservation {
  type: EventType
  at?: number
  actorId?: string
  actorName?: string
  workId?: string
  workAuthorId?: string
  threadId?: string
  commentId?: string
  parentCommentId?: string
  replyTargetId?: string
  groupId?: string
  conversationId?: string
  seq?: string
  text?: string
  mentionedUserIds?: string[]
  attachments?: InboundAttachment[]
  isMutualFriend?: boolean
  confidence?: 'high' | 'low'
  locator?: string
  source?: ChannelEvent['source']
}

export interface WatcherContext {
  ownerUid: string
  avatarUid: string
  avatarNickname?: string
}

function mentionsAvatarByText(text: string | undefined, nickname: string | undefined): boolean {
  const nick = (nickname ?? '').trim()
  if (!nick || !text) return false
  const escaped = nick.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`@${escaped}(?:\\s|$|[，。！？、：:,.!?\\n])`).test(text)
}

export abstract class Watcher {
  abstract readonly id: string
  abstract readonly account: AccountRole
  protected readonly channel: DouyinChannel
  protected readonly ctx: WatcherContext

  constructor(channel: DouyinChannel, ctx: WatcherContext) {
    this.channel = channel
    this.ctx = ctx
  }

  /** 把原始观测映射成事件；返回 null 表示这条观测对本 watcher 无意义 */
  abstract map(raw: RawObservation, now: number): ChannelEvent | null

  /** 轮询型 watcher 的钩子（推送型直接返回空） */
  async poll(): Promise<RawObservation[]> {
    return []
  }
}

function baseEvent(type: EventType, receivedBy: AccountRole, at: number): ChannelEvent {
  return {
    id: 'pending',
    type,
    at,
    receivedBy,
    // 决策 D2：只有 Avatar 能发
    sendAs: 'avatar',
    source: 'notify',
    confidence: 'low',
  }
}

/** Owner 通知：主人被 @、主人评论被回复、主人作品被评论 */
export class OwnerNotificationWatcher extends Watcher {
  readonly id = 'OwnerNotificationWatcher'
  readonly account: AccountRole = 'owner'
  private readonly seen = new Set<string>()

  /**
   * 主人视角的通知：被 @、评论被回复。
   * 明确边界：这里只能拿到「主人账号自己收到的」通知，**不是全站提及**。
   */
  async poll(): Promise<RawObservation[]> {
    const rows = await this.channel.listNotifications({ limit: 20 })
    const out: RawObservation[] = []
    for (const n of rows) {
      const key = `${n.kind}:${n.workId ?? '-'}:${n.commentId ?? '-'}:${n.actorId ?? '-'}`
      if (this.seen.has(key)) continue
      this.seen.add(key)
      if (n.kind === 'mention') {
        out.push({
          type: 'owner.mention',
          at: n.at,
          actorId: n.actorId,
          actorName: n.actorName,
          workId: n.workId,
          workAuthorId: n.workAuthorId ?? this.ctx.ownerUid,
          commentId: n.commentId,
          text: n.text,
          mentionedUserIds: n.mentionIds,
          attachments: n.attachments,
          confidence: n.hasLocator ? 'high' : 'low',
          locator: n.hasLocator ? 'notify-ids' : 'notify-only',
          source: 'notify',
        })
      } else if (n.kind === 'comment_reply') {
        out.push({
          type: 'owner.comment.replied',
          at: n.at,
          actorId: n.actorId,
          actorName: n.actorName,
          workId: n.workId,
          workAuthorId: n.workAuthorId ?? this.ctx.ownerUid,
          commentId: n.commentId,
          parentCommentId: n.parentCommentId,
          text: n.text,
          mentionedUserIds: n.mentionIds,
          attachments: n.attachments,
          confidence: n.hasLocator ? 'high' : 'low',
          locator: n.hasLocator ? 'notify-ids' : 'notify-only',
          source: 'notify',
        })
      } else if (n.kind === 'work_comment') {
        if (n.actorId && n.actorId === this.ctx.avatarUid) continue
        out.push({
          type: 'comment.created',
          at: n.at,
          actorId: n.actorId,
          actorName: n.actorName,
          workId: n.workId,
          workAuthorId: n.workAuthorId ?? this.ctx.ownerUid,
          threadId: n.commentId,
          commentId: n.commentId,
          text: n.text,
          mentionedUserIds: n.mentionIds,
          attachments: n.attachments,
          confidence: n.hasLocator ? 'high' : 'low',
          locator: n.hasLocator ? 'notify-ids' : 'notify-only',
          source: 'notify',
        })
      }
    }
    return out
  }

  map(raw: RawObservation, now: number): ChannelEvent | null {
    const at = raw.at ?? now
    const type = raw.type
    // 注意：不要在这里接 comment.created——那是 OwnerCreatorWatcher 的活，
    // 否则作品增量评论会被当成「通知」且 locator 记错。
    if (type === 'owner.mention' || type === 'owner.comment.replied') {
      const e = baseEvent(type, 'owner', at)
      return {
        ...e,
        actorId: raw.actorId,
        actorName: raw.actorName,
        workId: raw.workId,
        workAuthorId: raw.workAuthorId ?? this.ctx.ownerUid,
        threadId: raw.threadId,
        commentId: raw.commentId,
        parentCommentId: raw.parentCommentId,
        text: raw.text,
        attachments: raw.attachments,
        // 通知里通常没有 ID：有 ID 才给 high
        confidence: raw.commentId ? 'high' : 'low',
        locator: raw.commentId ? 'notify-ids' : 'notify-only',
        source: 'notify',
      }
    }
    return null
  }
}

/** 主人作品评论区增量（靠 listComments 差异，支持自动发现主人作品 + 手工配置合并） */
export class OwnerCreatorWatcher extends Watcher {
  readonly id = 'OwnerCreatorWatcher'
  readonly account: AccountRole = 'owner'
  private readonly seen = new Set<string>()
  private discoveredIds: string[] = []
  private lastDiscoverAt = 0

  private readonly watchWorks: () => string[]
  private readonly cursors?: CursorStore
  private readonly creatorConfig?: () => CreatorWatchFeature | undefined
  private readonly now: () => number
  private readonly discoverIntervalMs: number
  private readonly onDiscoverError?: (error: unknown) => void

  constructor(
    channel: DouyinChannel,
    ctx: WatcherContext,
    watchWorks: () => string[],
    cursors?: CursorStore,
    opts: {
      creatorConfig?: () => CreatorWatchFeature | undefined
      now?: () => number
      discoverIntervalMs?: number
      onDiscoverError?: (error: unknown) => void
    } = {},
  ) {
    super(channel, ctx)
    this.watchWorks = watchWorks
    this.cursors = cursors
    this.creatorConfig = opts.creatorConfig
    this.now = opts.now ?? (() => Date.now())
    this.discoverIntervalMs = opts.discoverIntervalMs ?? 10 * 60_000
    this.onDiscoverError = opts.onDiscoverError
  }

  map(raw: RawObservation, now: number): ChannelEvent | null {
    if (raw.type !== 'comment.created') return null
    if (raw.workAuthorId && raw.workAuthorId !== this.ctx.ownerUid) return null
    const at = raw.at ?? now
    const e = baseEvent('comment.created', 'owner', at)
    return {
      ...e,
      actorId: raw.actorId,
      actorName: raw.actorName,
      workId: raw.workId,
      workAuthorId: this.ctx.ownerUid,
      threadId: raw.threadId ?? raw.commentId,
      commentId: raw.commentId,
      text: raw.text,
      mentionedUserIds: raw.mentionedUserIds,
      attachments: raw.attachments,
      confidence: raw.commentId ? 'high' : 'low',
      locator: raw.locator ?? (raw.commentId ? 'page-query' : 'text-match'),
      source: raw.source ?? 'dom',
    }
  }

  /** 解析当前应监控的作品 ID 集合：自动发现（按 scope + 节流缓存）与手工配置合并，再过黑白名单 */
  async resolveWorkIds(): Promise<string[]> {
    const manual = this.watchWorks()
    const cw = this.creatorConfig?.()
    if (cw && !cw.enabled) return []

    const combined = new Set<string>(manual)
    if (cw) {
      for (const id of cw.workIds ?? []) if (id) combined.add(id)
      if (cw.scope !== 'ids' && typeof this.channel.listUserWorks === 'function') {
        const now = this.now()
        const needRefresh = !this.lastDiscoverAt || now - this.lastDiscoverAt >= this.discoverIntervalMs
        if (needRefresh) {
          try {
            const limit = cw.scope === 'latest' ? Math.max(1, cw.latestCount) : 50
            const works = await this.channel.listUserWorks({ uid: this.ctx.ownerUid, limit })
            this.discoveredIds = works.map((w) => w.workId).filter(Boolean)
            this.lastDiscoverAt = now
          } catch (error) {
            this.onDiscoverError?.(error)
          }
        }
        const selected = cw.scope === 'latest'
          ? this.discoveredIds.slice(0, Math.max(1, cw.latestCount))
          : this.discoveredIds
        for (const id of selected) combined.add(id)
      }
      const white = cw.workWhitelist?.length ? new Set(cw.workWhitelist) : undefined
      const black = cw.workBlacklist?.length ? new Set(cw.workBlacklist) : undefined
      return [...combined].filter((id) => (!white || white.has(id)) && (!black || !black.has(id)))
    }
    return [...combined]
  }

  /** 真轮询：自动发现 + 手工配置作品 → 增量读评论 */
  async poll(): Promise<RawObservation[]> {
    const out: RawObservation[] = []
    const limit = Math.max(1, Math.min(100, this.creatorConfig?.()?.maxCommentsPerPoll ?? 50))
    for (const workId of await this.resolveWorkIds()) {
      const page = await this.channel.listComments({ workId, limit })
      // 游标只为「重启后不重放」服务；seen 负责本次进程内的去重
      const key = `creator:${workId}`
      const cursor = this.cursors?.get(key)
      if (cursor && page.items.every((c) => c.commentId <= cursor)) continue
      const maxId = page.items.reduce((m, c) => (c.commentId > m ? c.commentId : m), cursor ?? '')
      const cw = this.creatorConfig?.()
      for (const c of page.items) {
        if (cursor && c.commentId <= cursor) continue
        const seenKey = `${workId}:${c.commentId}`
        if (this.seen.has(seenKey)) continue
        this.seen.add(seenKey)
        if (c.authorId === this.ctx.avatarUid) continue // 机器人自己发的不触发，防自问自答
        if (c.authorId === this.ctx.ownerUid) {
          if (cw?.blockOwnerComments === true) continue // 开启「屏蔽主账号评论」时含 @ 也全部拦截
          const ownerMentionsAvatar = Boolean(this.ctx.avatarUid && c.mentionIds?.includes(this.ctx.avatarUid))
          if (!ownerMentionsAvatar) continue // 主人普通自评不触发；主人显式 @ 机器人需放行
        }
        if (cw?.skipOwnerReplied || cw?.skipAvatarReplied) {
          const repliedSet = new Set<string>(c.repliedAuthorIds ?? [])
          for (const r of c.replies ?? []) if (r.authorId) repliedSet.add(r.authorId)
          let ownerDone = Boolean(cw.skipOwnerReplied && this.ctx.ownerUid && repliedSet.has(this.ctx.ownerUid))
          let avatarDone = Boolean(cw.skipAvatarReplied && this.ctx.avatarUid && repliedSet.has(this.ctx.avatarUid))
          if (!ownerDone && !avatarDone && (c.replyCount ?? 0) > 0 && typeof this.channel.readThread === 'function') {
            try {
              const thread = await this.channel.readThread({ workId, commentId: c.commentId })
              for (const r of thread) if (r.authorId) repliedSet.add(r.authorId)
              ownerDone = Boolean(cw.skipOwnerReplied && this.ctx.ownerUid && repliedSet.has(this.ctx.ownerUid))
              avatarDone = Boolean(cw.skipAvatarReplied && this.ctx.avatarUid && repliedSet.has(this.ctx.avatarUid))
            } catch {
              // 读楼失败不阻塞其他评论轮询
            }
          }
          if (ownerDone || avatarDone) continue
        }
        out.push({
          type: 'comment.created',
          actorId: c.authorId,
          actorName: c.authorName,
          workId,
          workAuthorId: this.ctx.ownerUid,
          threadId: c.commentId,
          commentId: c.commentId,
          text: c.text,
          mentionedUserIds: c.mentionIds,
          attachments: c.attachments,
          confidence: 'high',
          locator: 'page-query',
          source: 'poll',
        })
      }
      if (maxId && maxId !== cursor) this.cursors?.set(key, maxId)
    }
    return out
  }

  reset(): void {
    this.seen.clear()
    this.discoveredIds = []
    this.lastDiscoverAt = 0
  }
}

/** Avatar 通知：别人 @ 机器人、别人回复机器人的评论 */
export class AvatarNotificationWatcher extends Watcher {
  readonly id = 'AvatarNotificationWatcher'
  readonly account: AccountRole = 'avatar'
  private readonly seen = new Set<string>()
  private readonly workAuthorCache = new Map<string, string>()

  private async resolveWorkAuthor(workId?: string, given?: string): Promise<string | undefined> {
    if (given) {
      if (workId) this.workAuthorCache.set(workId, given)
      return given
    }
    if (!workId) return undefined
    if (this.workAuthorCache.has(workId)) return this.workAuthorCache.get(workId)
    try {
      const meta = await this.channel.getWork({ workId })
      if (meta?.authorId) {
        this.workAuthorCache.set(workId, meta.authorId)
        return meta.authorId
      }
    } catch {
      /* 查作品作者失败不阻断通知流 */
    }
    return undefined
  }

  /** 真轮询：读自己的通知面板；没有 commentId 的通知仍然产出，但置信度是 low */
  async poll(): Promise<RawObservation[]> {
    const rows = await this.channel.listNotifications({ limit: 20 })
    const out: RawObservation[] = []
    for (const n of rows) {
      const key = `${n.kind}:${n.workId ?? '-'}:${n.commentId ?? '-'}:${n.actorId ?? '-'}`
      if (this.seen.has(key)) continue
      this.seen.add(key)
      if (n.kind !== 'mention' && n.kind !== 'comment_reply') continue
      const workAuthorId = await this.resolveWorkAuthor(n.workId, n.workAuthorId)
      out.push({
        type: n.kind === 'mention' ? 'avatar.mention' : 'comment.replied',
        at: n.at,
        actorId: n.actorId,
        actorName: n.actorName,
        workId: n.workId,
        workAuthorId,
        commentId: n.commentId,
        parentCommentId: n.parentCommentId,
        text: n.text,
        mentionedUserIds: n.mentionIds,
        attachments: n.attachments,
        isMutualFriend: n.isMutualFriend,
        // 通知里有没有可定位 ID，决定上层敢不敢公开回复
        confidence: n.hasLocator ? 'high' : 'low',
        locator: n.hasLocator ? 'notify-ids' : 'notify-only',
        source: 'notify',
      })
    }
    return out
  }

  map(raw: RawObservation, now: number): ChannelEvent | null {
    const at = raw.at ?? now
    if (raw.type !== 'avatar.mention' && raw.type !== 'comment.replied') return null
    const e = baseEvent(raw.type, 'avatar', at)
    const hintedFriend =
      raw.isMutualFriend === true &&
      raw.actorId !== this.ctx.ownerUid &&
      raw.actorId !== this.ctx.avatarUid
    return {
      ...e,
      actorId: raw.actorId,
      actorName: raw.actorName,
      ...(hintedFriend ? { actorRelation: 'friend' as const } : {}),
      workId: raw.workId,
      workAuthorId: raw.workAuthorId,
      threadId: raw.threadId,
      commentId: raw.commentId,
      parentCommentId: raw.parentCommentId,
      replyTargetId: raw.replyTargetId,
      text: raw.text,
      attachments: raw.attachments,
      confidence: raw.commentId ? 'high' : 'low',
      locator: raw.commentId ? 'notify-ids' : 'notify-only',
      source: 'notify',
    }
  }
}

/** Avatar 私信（含被动 WS / DOM / 轮询三种来源） */
export class AvatarDMWatcher extends Watcher {
  readonly id = 'AvatarDMWatcher'
  readonly account: AccountRole = 'avatar'
  private readonly cursors?: CursorStore
  private readonly onError?: (error: unknown) => void

  constructor(channel: DouyinChannel, ctx: WatcherContext, cursors?: CursorStore, onError?: (error: unknown) => void) {
    super(channel, ctx)
    this.cursors = cursors
    this.onError = onError
  }

  /**
   * 真轮询：先凭侧边栏最新消息 ID 跳过未变化/自己刚发的旧会话，仅打开有新消息的会话；
   * 单会话异常隔离，绝不因某条陈年会话超时而丢弃其他会话已读出的新消息或错误推进游标。
   */
  async poll(): Promise<RawObservation[]> {
    const out: RawObservation[] = []
    const convs = await this.channel.listConversations({ limit: 30 })
    for (const conv of convs) {
      if (conv.isGroup) continue // 群归 AvatarGroupWatcher
      const key = `dm:${conv.conversationId}`
      const cursor = this.cursors?.get(key)
      // 侧边栏已带服务端最新消息 ID 且 <= 游标：直接跳过，不再无谓点击旧会话
      if (cursor && conv.lastMessageId && conv.lastMessageId <= cursor) continue
      // 侧边栏最新消息是机器人自己刚发的：直接同步游标并跳过打开
      if (conv.lastMessageId && conv.lastSenderId && conv.lastSenderId === this.ctx.avatarUid) {
        if (!cursor || conv.lastMessageId > cursor) this.cursors?.set(key, conv.lastMessageId)
        continue
      }
      let msgs: ChatMessage[]
      try {
        msgs = await this.channel.readMessages({ conversationId: conv.conversationId, limit: 20 })
      } catch (error) {
        this.onError?.(error)
        continue
      }
      let newest = cursor
      for (const m of msgs) {
        const seq = m.seq ?? `${m.at ?? 0}`
        if (cursor && seq <= cursor) continue
        if (!newest || seq > newest) newest = seq
        if (m.senderId && m.senderId === this.ctx.avatarUid) continue // 自己发的不触发
        if (!m.text.trim() && !m.mediaKind && !m.attachments?.length) continue
        out.push({
          type: 'dm.received',
          at: m.at,
          actorId: m.senderId,
          actorName: m.senderName,
          conversationId: conv.conversationId,
          seq,
          text: m.text,
          mentionedUserIds: m.mentionedUserIds,
          attachments: m.attachments,
          confidence: 'high',
          locator: m.seq ? 'seq' : 'conversation',
          source: 'poll',
        })
      }
      if (newest && newest !== cursor) this.cursors?.set(key, newest)
    }
    return out
  }

  map(raw: RawObservation, now: number): ChannelEvent | null {
    if (raw.type !== 'dm.received') return null
    const at = raw.at ?? now
    const e = baseEvent('dm.received', 'avatar', at)
    return {
      ...e,
      actorId: raw.actorId,
      actorName: raw.actorName,
      conversationId: raw.conversationId,
      seq: raw.seq,
      text: raw.text,
      attachments: raw.attachments,
      // 私信只要会话对得上就算高可信（不需要在评论区定位）
      confidence: 'high',
      locator: raw.seq ? 'seq' : 'conversation',
      source: raw.source ?? 'ws',
    }
  }
}

/** Avatar 群聊：只有 @ 到机器人才升级为 group.mention */
export class AvatarGroupWatcher extends Watcher {
  readonly id = 'AvatarGroupWatcher'
  readonly account: AccountRole = 'avatar'
  private readonly cursors?: CursorStore
  private readonly onMembers?: (groupId: string, members: Array<{ uid: string; name?: string }>) => void
  private readonly onError?: (error: unknown) => void

  constructor(
    channel: DouyinChannel,
    ctx: WatcherContext,
    cursors?: CursorStore,
    onMembers?: (groupId: string, members: Array<{ uid: string; name?: string }>) => void,
    onError?: (error: unknown) => void,
  ) {
    super(channel, ctx)
    this.cursors = cursors
    this.onMembers = onMembers
    this.onError = onError
  }

  /** 真轮询：群会话单独走一条游标，跳过未变化群，单群异常隔离 */
  async poll(): Promise<RawObservation[]> {
    const out: RawObservation[] = []
    const convs = (await this.channel.listConversations({ limit: 30 })).filter((c) => c.isGroup)
    for (const conv of convs) {
      const key = `group:${conv.conversationId}`
      const cursor = this.cursors?.get(key)
      if (cursor && conv.lastMessageId && conv.lastMessageId <= cursor) continue
      if (conv.lastMessageId && conv.lastSenderId && conv.lastSenderId === this.ctx.avatarUid) {
        if (!cursor || conv.lastMessageId > cursor) this.cursors?.set(key, conv.lastMessageId)
        continue
      }
      let msgs: ChatMessage[]
      try {
        msgs = await this.channel.readMessages({ conversationId: conv.conversationId, limit: 20 })
      } catch (error) {
        this.onError?.(error)
        continue
      }
      let newest = cursor
      for (const m of msgs) {
        const seq = m.seq ?? `${m.at ?? 0}`
        if (cursor && seq <= cursor) continue
        if (!newest || seq > newest) newest = seq
        if (m.senderId && m.senderId === this.ctx.avatarUid) continue
        if (!m.text.trim() && !m.mediaKind && !m.attachments?.length) continue
        const mentioned =
          classifyMention(m.mentionedUserIds, this.ctx.avatarUid) ||
          mentionsAvatarByText(m.text, this.ctx.avatarNickname)
        out.push({
          type: mentioned ? 'group.mention' : 'group.received',
          at: m.at,
          actorId: m.senderId,
          actorName: m.senderName,
          groupId: conv.conversationId,
          seq,
          text: m.text,
          mentionedUserIds: m.mentionedUserIds,
          attachments: m.attachments,
          confidence: 'high',
          locator: mentioned ? 'mention' : 'group',
          source: 'poll',
        })
        if (m.senderId && this.onMembers) this.onMembers(conv.conversationId, [{ uid: m.senderId, name: m.senderName }])
      }
      if (newest && newest !== cursor) this.cursors?.set(key, newest)
    }
    return out
  }

  map(raw: RawObservation, now: number): ChannelEvent | null {
    if (raw.type !== 'group.received' && raw.type !== 'group.mention') return null
    const at = raw.at ?? now
    const mentioned =
      classifyMention(raw.mentionedUserIds, this.ctx.avatarUid) ||
      mentionsAvatarByText(raw.text, this.ctx.avatarNickname)
    const type: EventType = mentioned || raw.type === 'group.mention' ? 'group.mention' : 'group.received'
    const e = baseEvent(type, 'avatar', at)
    return {
      ...e,
      actorId: raw.actorId,
      actorName: raw.actorName,
      groupId: raw.groupId,
      seq: raw.seq,
      text: raw.text,
      mentionedUserIds: raw.mentionedUserIds,
      attachments: raw.attachments,
      confidence: 'high',
      locator: mentioned ? 'mention' : 'group',
      source: raw.source ?? 'ws',
    }
  }
}

export interface BusOptions {
  pipeline: Pipeline
  owner: DouyinChannel
  avatar: DouyinChannel
  ctx: WatcherContext
  watchWorks?: () => string[]
  creatorConfig?: () => CreatorWatchFeature | undefined
  discoverIntervalMs?: number
  /** 游标持久化（缺省则不持久，仍能跑但不跨重启） */
  cursors?: CursorStore
  /** 群成员发现回调（写 group_members） */
  onGroupMembers?: (groupId: string, members: Array<{ uid: string; name?: string }>) => void
  now?: () => number
  pollIntervalMs?: number
  /** 对齐 AuraBot 连发防抖合并窗口（毫秒）；未配置或 <=0 时即时入队 */
  mergeWindowMs?: () => number
  onPollError?: (watcher: string, error: unknown) => void
}

/** 把同会话同一人在短窗口内连发的私信/群聊事件合并为一条，避免一连发触发多轮回复。 */
export function mergeBatchEvents(events: ChannelEvent[]): ChannelEvent {
  if (events.length === 1) return events[0]
  const latest = events[events.length - 1]
  const texts = events.map((e) => (e.text ?? '').trim()).filter(Boolean)
  const attachments = events.flatMap((e) => e.attachments ?? [])
  const mentioned = [...new Set(events.flatMap((e) => e.mentionedUserIds ?? []))]
  const hasGroupMention = events.some((e) => e.type === 'group.mention')
  return {
    ...latest,
    type: hasGroupMention ? 'group.mention' : latest.type,
    text: texts.join('\n') || latest.text,
    ...(attachments.length ? { attachments } : {}),
    ...(mentioned.length ? { mentionedUserIds: mentioned } : {}),
  }
}

/** 事件总线：所有 watcher 的观测统一进 pipeline（一个入口、一套去重） */
export class WatcherBus {
  readonly watchers: Watcher[]
  private generation = 0
  private active = new Set<Promise<unknown>>()
  private timers: Array<ReturnType<typeof setInterval>> = []
  private debounceBatches = new Map<string, { timer: ReturnType<typeof setTimeout>; events: ChannelEvent[] }>()
  private unsubs: Array<() => void> = []
  private readonly now: () => number
  private readonly opts: BusOptions

  constructor(opts: BusOptions) {
    this.opts = opts
    this.now = opts.now ?? (() => Date.now())
    this.watchers = [
      new OwnerNotificationWatcher(opts.owner, opts.ctx),
      new OwnerCreatorWatcher(opts.owner, opts.ctx, opts.watchWorks ?? (() => []), opts.cursors, {
        creatorConfig: opts.creatorConfig,
        now: this.now,
        discoverIntervalMs: opts.discoverIntervalMs,
        onDiscoverError: (err) => opts.onPollError?.('OwnerCreatorWatcher:discover', err),
      }),
      new AvatarNotificationWatcher(opts.avatar, opts.ctx),
      new AvatarDMWatcher(opts.avatar, opts.ctx, opts.cursors, (err) => opts.onPollError?.('AvatarDMWatcher', err)),
      new AvatarGroupWatcher(opts.avatar, opts.ctx, opts.cursors, opts.onGroupMembers, (err) => opts.onPollError?.('AvatarGroupWatcher', err)),
    ]
  }

  /** 单条投递：从原始观测找第一个能 map 的 watcher */
  async deliver(raw: RawObservation): Promise<{ watcher: string; status: string; reason: string } | undefined> {
    for (const w of this.watchers) {
      const event = w.map(raw, this.now())
      if (!event) continue
      const res = await this.opts.pipeline.ingest(event)
      return { watcher: w.id, status: res.status, reason: res.reason }
    }
    return undefined
  }

  start(
    pollIntervalMs = this.opts.pollIntervalMs ?? 60_000,
    extra?: { chatPollIntervalMs?: number; notifyPollIntervalMs?: number },
  ): void {
    this.stop()
    const generation = this.generation
    const accountTails = new Map<AccountRole, Promise<void>>()
    const chatInterval = extra?.chatPollIntervalMs ?? pollIntervalMs
    const notifyInterval = extra?.notifyPollIntervalMs ?? pollIntervalMs
    // 订阅被动实时推送（如 DouYin_Spider WS / ChatStoreObserver 推送的私信/群聊事件），与轮询共用同一游标和 Pipeline 去重
    const dispatchIngest = (event: ChannelEvent) => {
      if (generation !== this.generation) return
      const task = (async () => {
        if (generation !== this.generation) return
        await this.opts.pipeline.ingest(event)
      })().catch((error) => {
        try { this.opts.onPollError?.('LivePush', error) } catch { /* ignore */ }
      }).finally(() => {
        this.active.delete(task)
      })
      this.active.add(task)
    }
    const onLiveEvent = (event: ChannelEvent) => {
      if (generation !== this.generation) return
      if (event.type === 'dm.received' && event.conversationId && event.seq) {
        const key = `dm:${event.conversationId}`
        const cursor = this.opts.cursors?.get(key)
        if (cursor && event.seq <= cursor) return
        this.opts.cursors?.set(key, event.seq)
      } else if ((event.type === 'group.received' || event.type === 'group.mention') && event.groupId && event.seq) {
        const key = `group:${event.groupId}`
        const cursor = this.opts.cursors?.get(key)
        if (cursor && event.seq <= cursor) return
        this.opts.cursors?.set(key, event.seq)
        if (event.actorId && this.opts.onGroupMembers) {
          this.opts.onGroupMembers(event.groupId, [{ uid: event.actorId, name: event.actorName }])
        }
      }
      const rawWindow = this.opts.mergeWindowMs?.() ?? 0
      const windowMs = Number.isFinite(rawWindow) && rawWindow > 0 ? Math.min(rawWindow, 15_000) : 0
      const batchKey =
        windowMs > 0 && event.type === 'dm.received' && event.conversationId
          ? `dm:${event.conversationId}:${event.actorId ?? ''}`
          : windowMs > 0 && (event.type === 'group.received' || event.type === 'group.mention') && event.groupId
            ? `group:${event.groupId}:${event.actorId ?? ''}`
            : undefined
      if (!batchKey) {
        dispatchIngest(event)
        return
      }
      const existing = this.debounceBatches.get(batchKey)
      if (existing) {
        clearTimeout(existing.timer)
        existing.events.push(event)
      }
      const events = existing ? existing.events : [event]
      const timer = setTimeout(() => {
        this.debounceBatches.delete(batchKey)
        if (generation !== this.generation) return
        dispatchIngest(mergeBatchEvents(events))
      }, windowMs)
      timer.unref?.()
      this.debounceBatches.set(batchKey, { timer, events })
    }
    for (const ch of [this.opts.avatar, this.opts.owner]) {
      if (typeof ch.subscribe === 'function') {
        this.unsubs.push(ch.subscribe(onLiveEvent))
      }
    }
    for (const w of this.watchers) {
      let polling = false
      const intervalMs =
        w.id === 'AvatarDMWatcher' || w.id === 'AvatarGroupWatcher'
          ? chatInterval
          : w.id === 'OwnerNotificationWatcher' || w.id === 'AvatarNotificationWatcher'
            ? notifyInterval
            : pollIntervalMs
      const tick = () => {
        if (polling || generation !== this.generation) return
        polling = true
        // 同一浏览器的通知、私信、群聊会切换页面，必须按账号串行。
        const previous = accountTails.get(w.account) ?? Promise.resolve()
        const task = previous.then(async () => {
          if (generation !== this.generation) return
          const raws = await w.poll()
          for (const raw of raws) {
            if (generation !== this.generation) break
            await this.deliver(raw)
          }
        }).catch((error) => {
          try { this.opts.onPollError?.(w.id, error) } catch { /* 审计失败不影响后续轮询 */ }
        }).finally(() => {
          polling = false
          this.active.delete(task)
        })
        accountTails.set(w.account, task)
        this.active.add(task)
      }
      const timer = setInterval(tick, intervalMs)
      tick()
      timer.unref?.()
      this.timers.push(timer)
    }
  }

  get busy(): boolean { return this.active.size > 0 }

  async whenIdle(): Promise<void> {
    while (this.active.size) await Promise.allSettled([...this.active])
  }

  stop(): void {
    this.generation += 1
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    for (const batch of this.debounceBatches.values()) clearTimeout(batch.timer)
    this.debounceBatches.clear()
    for (const off of this.unsubs) {
      try { off() } catch { /* ignore */ }
    }
    this.unsubs = []
  }

  get ids(): string[] {
    return this.watchers.map((w) => w.id)
  }
}

export { mentionTypeOf }
