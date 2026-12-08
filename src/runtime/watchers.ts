import type { AccountRole, ChannelEvent, EventType } from '../types.ts'
import type { DouyinChannel } from '../channel/contract.ts'
import type { Pipeline } from './pipeline.ts'
import { classifyMention, mentionTypeOf } from './mention.ts'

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

  map(raw: RawObservation, now: number): ChannelEvent | null {
    const at = raw.at ?? now
    const type = raw.type
    if (type === 'owner.mention' || type === 'owner.comment.replied' || type === 'comment.created') {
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

  constructor(channel: DouyinChannel, ctx: WatcherContext, watchWorks: () => string[]) {
    super(channel, ctx)
    this.watchWorks = watchWorks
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
      new OwnerCreatorWatcher(opts.owner, opts.ctx, opts.watchWorks ?? (() => [])),
      new AvatarNotificationWatcher(opts.avatar, opts.ctx),
      new AvatarDMWatcher(opts.avatar, opts.ctx),
      new AvatarGroupWatcher(opts.avatar, opts.ctx),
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
