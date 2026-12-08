import { randomUUID } from 'node:crypto'
import type { AccountRole, ChannelEvent, MediaRef, Outbound, SendReceipt, SendTarget } from '../types.ts'
import type { ChannelStatus, CommentNode, CommentPage, DouyinChannel, Frame, WorkMeta } from './contract.ts'
import { NotSupportedError, OwnerReadOnlyError } from './contract.ts'

export interface MockOptions {
  role: AccountRole
  /** 模拟发送结果；默认 confirmed */
  sendResult?: SendReceipt['status'] | ((op: string) => SendReceipt['status'])
  /** 模拟不可登录 */
  loggedIn?: boolean
  works?: Record<string, WorkMeta>
  comments?: Record<string, CommentNode[]>
  /** 抽帧失败（模拟 ffmpeg 不可用） */
  framesUnavailable?: boolean
}

export interface MockChannel extends DouyinChannel {
  /** 测试用：投递一条事件 */
  emit(e: ChannelEvent): void
  /** 测试用：取发送记录 */
  sent(): Array<{ operationId: string; target: SendTarget; content: string; at: number }>
}

export function createMockChannel(opts: MockOptions): MockChannel {
  const handlers = new Set<(e: ChannelEvent) => void>()
  const outbox: Array<{ operationId: string; target: SendTarget; content: string; at: number }> = []
  const readOnly = opts.role === 'owner'

  const role = opts.role

  const channel: MockChannel = {
    role,
    readOnly,

    async status(): Promise<ChannelStatus> {
      return {
        role,
        loggedIn: opts.loggedIn !== false,
        browser: opts.loggedIn === false ? 'down' : 'up',
        transport: 'mock',
        passiveListening: true,
        eventSource: 'ws',
        note: readOnly ? '主人账号只读通道' : '机器人账号',
      }
    },

    async listComments({ workId, limit = 20 }): Promise<CommentPage> {
      const all = opts.comments?.[workId] ?? []
      return { workId, items: all.slice(0, limit), hasMore: all.length > limit }
    },

    async readThread({ workId, commentId }): Promise<CommentNode[]> {
      const all = opts.comments?.[workId] ?? []
      const root = all.find((c) => c.commentId === commentId)
      return root?.replies ?? []
    },

    async getWork({ workId }): Promise<WorkMeta> {
      const meta = opts.works?.[workId]
      if (!meta) throw new NotSupportedError(`作品 ${workId} 不存在于 mock 数据`)
      return meta
    },

    async fetchMedia({ workId }): Promise<MediaRef[]> {
      if (!opts.works?.[workId]) throw new NotSupportedError(`作品 ${workId} 不存在于 mock 数据`)
      return [{ kind: 'video', url: `mock://work/${workId}.mp4`, durationSeconds: opts.works?.[workId]?.durationSeconds }]
    },

    async extractFrames({ workId, seconds }): Promise<Frame[]> {
      if (opts.framesUnavailable) throw new NotSupportedError('ffmpeg 不可用（模拟）')
      const list = seconds ?? [0, 5, 10, 15]
      return list.map((s) => ({ seconds: s, localPath: `mock://frame/${workId}-${s}.jpg`, bytes: 120_000 }))
    },

    async send(out: Outbound, operationId: string): Promise<SendReceipt> {
      if (readOnly) throw new OwnerReadOnlyError()
      outbox.push({ operationId, target: out.target, content: out.content, at: Date.now() })
      const status =
        typeof opts.sendResult === 'function'
          ? opts.sendResult(operationId)
          : (opts.sendResult ?? 'confirmed')
      return {
        status,
        messageId: status === 'confirmed' ? randomUUID() : undefined,
        at: Date.now(),
      }
    },

    subscribe(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },

    emit(e) {
      for (const h of handlers) h(e)
    },

    sent() {
      return [...outbox]
    },
  }

  return channel
}
