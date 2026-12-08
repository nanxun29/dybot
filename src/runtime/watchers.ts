import type { AccountRole, ChannelEvent, EventType } from '../types.ts'
import type { DouyinChannel } from '../channel/contract.ts'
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
  confidence?: 'high' | 'low'
  locator?: string
  source?: ChannelEvent['source']
}

export interface WatcherContext {
  ownerUid: string
  avatarUid: string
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
          workAuthorId: this.ctx.ownerUid,
          commentId: n.commentId,
          text: n.text,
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
          workAuthorId: this.ctx.ownerUid,
          commentId: n.commentId,
          parentCommentId: n.parentCommentId,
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
        // 通知里通常没有 ID：有 ID 才给 high
        confidence: raw.commentId ? 'high' : 'low',
        locator: raw.commentId ? 'notify-ids' : 'notify-only',
        source: 'notify',
      }
    }
    return null
  }
}

/** 主人作品评论区增量（靠 listComments 差异，不靠通知） */
export class OwnerCreatorWatcher extends Watcher {
  readonly id = 'OwnerCreatorWatcher'
  readonly account: AccountRole = 'owner'
  private readonly seen = new Set<string>()

  private readonly watchWorks: () => string[]
  private readonly cursors?: CursorStore

  constructor(channel: DouyinChannel, ctx: WatcherContext, watchWorks: () => string[], cursors?: CursorStore) {
    super(channel, ctx)
    this.watchWorks = watchWorks
    this.cursors = cursors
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
      confidence: raw.commentId ? 'high' : 'low',
      locator: raw.commentId ? 'page-query' : 'text-match',
      source: 'dom',
    }
  }

  /** 真轮询：允许测试注入 work 列表；无 work 时返回空 */
  async poll(): Promise<RawObservation[]> {
    const out: RawObservation[] = []
    for (const workId of this.watchWorks()) {
      const page = await this.channel.listComments({ workId, limit: 50 })
      // 游标只为「重启后不重放」服务；seen 负责本次进程内的去重
      const key = `creator:${workId}`
      const cursor = this.cursors?.get(key)
      if (cursor && page.items.every((c) => c.commentId <= cursor)) continue
      const maxId = page.items.reduce((m, c) => (c.commentId > m ? c.commentId : m), cursor ?? '')
      for (const c of page.items) {
        const key = `${workId}:${c.commentId}`
        if (this.seen.has(key)) continue
        this.seen.add(key)
        if (c.authorId === this.ctx.ownerUid) continue // 主人自己发的不触发
        out.push({
          type: 'comment.created',
          actorId: c.authorId,
          actorName: c.authorName,
          workId,
          workAuthorId: this.ctx.ownerUid,
          threadId: c.commentId,
          commentId: c.commentId,
          text: c.text,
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
  }
}

/** Avatar 通知：别人 @ 机器人、别人回复机器人的评论 */
export class AvatarNotificationWatcher extends Watcher {
  readonly id = 'AvatarNotificationWatcher'
  readonly account: AccountRole = 'avatar'
  private readonly seen = new Set<string>()

  /** 真轮询：读自己的通知面板；没有 commentId 的通知仍然产出，但置信度是 low */
  async poll(): Promise<RawObservation[]> {
    const rows = await this.channel.listNotifications({ limit: 20 })
    const out: RawObservation[] = []
    for (const n of rows) {
      const key = `${n.kind}:${n.workId ?? '-'}:${n.commentId ?? '-'}:${n.actorId ?? '-'}`
      if (this.seen.has(key)) continue
      this.seen.add(key)
      if (n.kind !== 'mention' && n.kind !== 'comment_reply') continue
      out.push({
        type: n.kind === 'mention' ? 'avatar.mention' : 'comment.replied',
        at: n.at,
        actorId: n.actorId,
        actorName: n.actorName,
        workId: n.workId,
        commentId: n.commentId,
        parentCommentId: n.parentCommentId,
        text: n.text,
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
    return {
      ...e,
      actorId: raw.actorId,
      actorName: raw.actorName,
      workId: raw.workId,
      workAuthorId: raw.workAuthorId,
      threadId: raw.threadId,
      commentId: raw.commentId,
      parentCommentId: raw.parentCommentId,
      replyTargetId: raw.replyTargetId,
      text: raw.text,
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

  constructor(channel: DouyinChannel, ctx: WatcherContext, cursors?: CursorStore) {
    super(channel, ctx)
    this.cursors = cursors
  }

  /**
   * 真轮询：遍历会话 → 读消息 → 只产出「比游标新」且不是自己发的。
   * 游标存 `dm:<conversationId>`，重启后从上次位置继续（补偿查询靠它，不靠重放）。
   */
  async poll(): Promise<RawObservation[]> {
    const out: RawObservation[] = []
    const convs = await this.channel.listConversations({ limit: 30 })
    for (const conv of convs) {
      if (conv.isGroup) continue // 群归 AvatarGroupWatcher
      const key = `dm:${conv.conversationId}`
      const cursor = this.cursors?.get(key)
      const msgs = await this.channel.readMessages({ conversationId: conv.conversationId, limit: 20 })
      let newest = cursor
      for (const m of msgs) {
        const seq = m.seq ?? `${m.at ?? 0}`
        if (cursor && seq <= cursor) continue
        if (!newest || seq > newest) newest = seq
        if (m.senderId && m.senderId === this.ctx.avatarUid) continue // 自己发的不触发
        if (!m.text.trim() && !m.mediaKind) continue
        out.push({
          type: 'dm.received',
          at: m.at,
          actorId: m.senderId,
          actorName: m.senderName,
          conversationId: conv.conversationId,
          seq,
          text: m.text,
          mentionedUserIds: m.mentionedUserIds,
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

  constructor(
    channel: DouyinChannel,
    ctx: WatcherContext,
    cursors?: CursorStore,
    onMembers?: (groupId: string, members: Array<{ uid: string; name?: string }>) => void,
  ) {
    super(channel, ctx)
    this.cursors = cursors
    this.onMembers = onMembers
  }

  /** 真轮询：群会话单独走一条游标，与私信互不影响 */
  async poll(): Promise<RawObservation[]> {
    const out: RawObservation[] = []
    const convs = (await this.channel.listConversations({ limit: 30 })).filter((c) => c.isGroup)
    for (const conv of convs) {
      const key = `group:${conv.conversationId}`
      const cursor = this.cursors?.get(key)
      const msgs = await this.channel.readMessages({ conversationId: conv.conversationId, limit: 20 })
      let newest = cursor
      for (const m of msgs) {
        const seq = m.seq ?? `${m.at ?? 0}`
        if (cursor && seq <= cursor) continue
        if (!newest || seq > newest) newest = seq
        if (m.senderId && m.senderId === this.ctx.avatarUid) continue
        if (!m.text.trim() && !m.mediaKind) continue
        const mentioned = classifyMention(m.mentionedUserIds, this.ctx.avatarUid)
        out.push({
          type: mentioned ? 'group.mention' : 'group.received',
          at: m.at,
          actorId: m.senderId,
          actorName: m.senderName,
          groupId: conv.conversationId,
          seq,
          text: m.text,
          mentionedUserIds: m.mentionedUserIds,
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
    const mentioned = classifyMention(raw.mentionedUserIds, this.ctx.avatarUid)
    const type: EventType = mentioned || raw.type === 'group.mention' ? 'group.mention' : 'group.received'
    const e = baseEvent(type, 'avatar', at)
    return {
      ...e,
      actorId: raw.actorId,
      actorName: raw.actorName,
      groupId: raw.groupId,
      seq: raw.seq,
      text: raw.text,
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
  /** 游标持久化（缺省则不持久，仍能跑但不跨重启） */
  cursors?: CursorStore
  /** 群成员发现回调（写 group_members） */
  onGroupMembers?: (groupId: string, members: Array<{ uid: string; name?: string }>) => void
  now?: () => number
  pollIntervalMs?: number
}

/** 事件总线：所有 watcher 的观测统一进 pipeline（一个入口、一套去重） */
export class WatcherBus {
  readonly watchers: Watcher[]
  private timers: Array<ReturnType<typeof setInterval>> = []
  private readonly now: () => number
  private readonly opts: BusOptions

  constructor(opts: BusOptions) {
    this.opts = opts
    this.now = opts.now ?? (() => Date.now())
    this.watchers = [
      new OwnerNotificationWatcher(opts.owner, opts.ctx),
      new OwnerCreatorWatcher(opts.owner, opts.ctx, opts.watchWorks ?? (() => []), opts.cursors),
      new AvatarNotificationWatcher(opts.avatar, opts.ctx),
      new AvatarDMWatcher(opts.avatar, opts.ctx, opts.cursors),
      new AvatarGroupWatcher(opts.avatar, opts.ctx, opts.cursors, opts.onGroupMembers),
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

  start(pollIntervalMs = this.opts.pollIntervalMs ?? 60_000): void {
    this.stop()
    for (const w of this.watchers) {
      const timer = setInterval(() => {
        void w
          .poll()
          .then(async (raws) => {
            for (const raw of raws) await this.deliver({ ...raw, type: raw.type ?? 'comment.created' } as RawObservation)
          })
          .catch(() => undefined)
      }, pollIntervalMs)
      timer.unref?.()
      this.timers.push(timer)
    }
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t)
    this.timers = []
  }

  get ids(): string[] {
    return this.watchers.map((w) => w.id)
  }
}

export { mentionTypeOf }
