import type { AccountRole, ChannelEvent, InboundAttachment, MediaRef, Outbound, SendReceipt } from '../types.ts'
import {
  NotSupportedError,
  OwnerReadOnlyError,
  type ChannelStatus,
  type ChatMessage,
  type CommentNode,
  type CommentPage,
  type ConversationRow,
  type DouyinChannel,
  type Frame,
  type NotificationRow,
  type WorkMeta,
} from './contract.ts'
import { classifyMention } from '../runtime/mention.ts'

export interface SpiderChannelOptions {
  role: AccountRole
  endpoint: string
  avatarUid?: string
  timeoutMs?: number
  /** 测试可注入假 fetch，生产默认使用全局 fetch */
  fetchImpl?: typeof fetch
  /** 是否开启 SSE 实时推送监听（默认 avatar 开启） */
  enableEvents?: boolean
  now?: () => number
}

export interface SpiderChannelHandle {
  channel: DouyinChannel & { push(event: ChannelEvent): void }
  stats(): { frames: number; dropped: number; connections: number; byChannel: Record<string, number> }
  close(): Promise<void>
}

interface SpiderEventPayload {
  type?: string
  conversationId?: string
  groupId?: string
  isGroup?: boolean
  seq?: string
  senderId?: string
  senderName?: string
  text?: string
  mentionedUserIds?: string[]
  workId?: string
  attachments?: InboundAttachment[]
  at?: number
}

/** 将 DouYin_Spider sidecar SSE 推送的原始消息转换为标准 ChannelEvent。 */
export function mapSpiderSseEvent(raw: SpiderEventPayload, role: AccountRole, avatarUid: string, now = Date.now): ChannelEvent | null {
  const seq = String(raw.seq ?? '').trim()
  const senderId = String(raw.senderId ?? '').trim()
  const isGroup = raw.isGroup === true || Boolean(raw.groupId && !raw.conversationId)
  const convId = String(isGroup ? (raw.groupId ?? raw.conversationId ?? '') : (raw.conversationId ?? '')).trim()
  if (!convId || !seq) return null
  if (avatarUid && senderId === avatarUid) return null
  const text = String(raw.text ?? '').trim()
  const attachments = Array.isArray(raw.attachments) && raw.attachments.length ? raw.attachments : undefined
  if (!text && !attachments) return null
  const mentions = Array.isArray(raw.mentionedUserIds) ? raw.mentionedUserIds.map(String).filter(Boolean) : []
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : now()

  if (isGroup) {
    const mentioned = classifyMention(mentions, avatarUid)
    return {
      id: `group:${convId}:seq:${seq}`,
      type: mentioned ? 'group.mention' : 'group.received',
      at,
      receivedBy: role,
      sendAs: 'avatar',
      actorId: senderId || undefined,
      actorName: raw.senderName,
      groupId: convId,
      seq,
      workId: raw.workId,
      text: text || undefined,
      attachments,
      mentionedUserIds: mentions.length ? mentions : undefined,
      confidence: 'high',
      locator: mentioned ? 'mention' : 'group',
      source: 'ws',
    }
  }
  return {
    id: `dm:${convId}:seq:${seq}`,
    type: 'dm.received',
    at,
    receivedBy: role,
    sendAs: 'avatar',
    actorId: senderId || undefined,
    actorName: raw.senderName,
    conversationId: convId,
    seq,
    workId: raw.workId,
    text: text || undefined,
    attachments,
    mentionedUserIds: mentions.length ? mentions : undefined,
    confidence: 'high',
    locator: 'seq',
    source: 'ws',
  }
}

/**
 * 可选 `DouYin_Spider` Python Sidecar 适配器（仅实现 DouyinChannel 契约，上层 Pipeline/DSH/面板零改动）。
 * 约束：
 * - Owner 角色任何写操作在发 HTTP 前即抛出 OwnerReadOnlyError（D2 硬红线）；
 * - 遇到 403/滑块/空响应/Cookie 失效明确返回 failed 错误码，绝不盲目重试；
 * - SSE 实时事件通过 subscribe() 推入 WatcherBus，共享游标与 event_keys 幂等去重。
 */
export function createSpiderChannel(opts: SpiderChannelOptions): SpiderChannelHandle {
  const baseUrl = opts.endpoint.replace(/\/+$/, '')
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 20_000
  const now = opts.now ?? (() => Date.now())
  const handlers = new Set<(e: ChannelEvent) => void>()
  let frames = 0
  let connected = false
  let closed = false
  let sseAbort: AbortController | undefined
  let sseReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let sseTimer: ReturnType<typeof setTimeout> | undefined

  const requestJson = async <T = Record<string, unknown>>(path: string, init?: RequestInit): Promise<T> => {
    const url = `${baseUrl}${path}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchFn(url, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
        signal: controller.signal,
      })
      const text = await res.text()
      let body: Record<string, unknown> = {}
      try {
        body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
      } catch {
        throw new NotSupportedError(`spider 响应非 JSON (HTTP ${res.status})`)
      }
      if (!res.ok) {
        const code = String(body.code ?? `HTTP_${res.status}`)
        const msg = String(body.error ?? body.detail ?? `HTTP ${res.status}`)
        throw new NotSupportedError(`spider(${code}): ${msg}`)
      }
      return body as T
    } finally {
      clearTimeout(timer)
    }
  }

  const push = (event: ChannelEvent) => {
    frames += 1
    for (const h of handlers) h(event)
  }

  const startSseLoop = () => {
    if (closed || opts.enableEvents === false || opts.role === 'owner') return
    let backoffMs = 1_500
    const connect = async () => {
      if (closed) return
      sseAbort = new AbortController()
      try {
        const res = await fetchFn(`${baseUrl}/events?role=${encodeURIComponent(opts.role)}`, {
          headers: { accept: 'text/event-stream' },
          signal: sseAbort.signal,
        })
        if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`)
        connected = true
        backoffMs = 1_500
        const reader = res.body.getReader()
        sseReader = reader
        const decoder = new TextDecoder()
        let buf = ''
        while (!closed) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let idx: number
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const dataLines = block
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim())
            if (!dataLines.length) continue
            try {
              const payload = JSON.parse(dataLines.join('\n')) as SpiderEventPayload
              const evt = mapSpiderSseEvent(payload, opts.role, opts.avatarUid ?? '', now)
              if (evt) push(evt)
            } catch {
              // 忽略单条损坏帧或心跳
            }
          }
        }
      } catch {
        // 断线自动指数退避重连
      } finally {
        sseReader = undefined
        connected = false
        if (!closed) {
          sseTimer = setTimeout(() => { void connect() }, backoffMs)
          sseTimer.unref?.()
          backoffMs = Math.min(30_000, backoffMs * 2)
        }
      }
    }
    void connect()
  }

  startSseLoop()

  const channel: DouyinChannel & { push(event: ChannelEvent): void } = {
    backend: 'spider',
    role: opts.role,
    readOnly: opts.role === 'owner',

    async status(): Promise<ChannelStatus> {
      try {
        const r = await requestJson<{ ok?: boolean; loggedIn?: boolean; note?: string }>(
          `/health?role=${encodeURIComponent(opts.role)}`,
        )
        return {
          role: opts.role,
          loggedIn: r.loggedIn === true,
          browser: r.ok === true ? 'up' : 'down',
          transport: 'remote-cdp',
          passiveListening: connected,
          eventSource: connected ? 'ws' : 'poll',
          note: r.note || 'DouYin_Spider Python Sidecar（可选协议后端）',
        }
      } catch (e) {
        return {
          role: opts.role,
          loggedIn: false,
          browser: 'down',
          transport: 'remote-cdp',
          passiveListening: false,
          eventSource: 'poll',
          note: `DouYin_Spider 不可达：${(e as Error).message}`,
        }
      }
    },

    async listComments({ workId, cursor, limit = 20 }): Promise<CommentPage> {
      const qs = new URLSearchParams({ role: opts.role, workId, limit: String(limit) })
      if (cursor) qs.set('cursor', cursor)
      const r = await requestJson<{ items?: CommentNode[]; cursor?: string; hasMore?: boolean }>(`/comments?${qs}`)
      return { workId, items: r.items ?? [], cursor: r.cursor, hasMore: r.hasMore === true }
    },

    async readThread({ workId, commentId }): Promise<CommentNode[]> {
      const qs = new URLSearchParams({ role: opts.role, workId, commentId })
      const r = await requestJson<{ items?: CommentNode[] }>(`/comments/replies?${qs}`)
      return r.items ?? []
    },

    async getWork({ workId }): Promise<WorkMeta> {
      const qs = new URLSearchParams({ role: opts.role, workId })
      const r = await requestJson<{ work?: WorkMeta }>(`/work?${qs}`)
      return r.work ?? { workId }
    },

    async listUserWorks({ uid, secUid, limit = 20 } = {}): Promise<WorkMeta[]> {
      const qs = new URLSearchParams({ role: opts.role, limit: String(limit) })
      if (uid) qs.set('uid', uid)
      if (secUid) qs.set('secUid', secUid)
      const r = await requestJson<{ items?: WorkMeta[] }>(`/works?${qs}`)
      return r.items ?? []
    },

    async fetchMedia({ workId }): Promise<MediaRef[]> {
      const qs = new URLSearchParams({ role: opts.role, workId })
      const r = await requestJson<{ media?: MediaRef[] }>(`/work?${qs}`)
      return r.media ?? []
    },

    async fetchAttachmentBytes({ url, skey }) {
      try {
        const qs = new URLSearchParams({ role: opts.role, url })
        if (skey) qs.set('skey', skey)
        const r = await requestJson<{
          ok?: boolean
          data?: string
          mediaType?: string
          encrypted?: boolean
          error?: string
        }>(`/media/fetch?${qs}`)
        if (r.ok && r.data) {
          return { ok: true, data: Buffer.from(r.data, 'base64'), mediaType: r.mediaType || 'application/octet-stream' }
        }
        return { ok: false, encrypted: r.encrypted === true, reason: r.error || 'fetch_failed' }
      } catch (e) {
        return { ok: false, reason: String((e as Error)?.message ?? e) }
      }
    },

    async extractFrames(): Promise<Frame[]> {
      throw new NotSupportedError('spider 后端暂不直接抽帧，请结合视频下载 URL 与 ffmpeg 使用')
    },

    async listConversations({ limit = 30 } = {}): Promise<ConversationRow[]> {
      const qs = new URLSearchParams({ role: opts.role, limit: String(limit) })
      const r = await requestJson<{ items?: ConversationRow[] }>(`/conversations?${qs}`)
      return r.items ?? []
    },

    async readMessages({ conversationId, limit = 20 }): Promise<ChatMessage[]> {
      const qs = new URLSearchParams({ role: opts.role, conversationId, limit: String(limit) })
      const r = await requestJson<{ items?: ChatMessage[] }>(`/conversations/messages?${qs}`)
      return r.items ?? []
    },

    async listNotifications({ limit = 20 } = {}): Promise<NotificationRow[]> {
      const qs = new URLSearchParams({ role: opts.role, limit: String(limit) })
      const r = await requestJson<{ items?: NotificationRow[] }>(`/notices?${qs}`)
      return r.items ?? []
    },

    async openConversation(): Promise<void> {
      // 纯协议接口无需切换浏览器标签
    },

    async send(out: Outbound, operationId: string): Promise<SendReceipt> {
      if (opts.role === 'owner') throw new OwnerReadOnlyError()
      try {
        const r = await requestJson<{ ok?: boolean; status?: SendReceipt['status']; messageId?: string; code?: string }>('/send', {
          method: 'POST',
          body: JSON.stringify({
            role: opts.role,
            target: out.target,
            content: out.content,
            ...(out.media ? { media: out.media } : {}),
            operationId,
          }),
        })
        if (r.ok === true || r.status === 'confirmed') {
          return { status: 'confirmed', messageId: r.messageId, at: now() }
        }
        return {
          status: r.status ?? 'failed',
          code: r.code ?? 'E_SPIDER_SEND_FAILED',
          at: now(),
        }
      } catch (e) {
        const msg = String((e as Error)?.message ?? e)
        const code = /challenge|captcha|verify|滑块/i.test(msg)
          ? 'E_CHALLENGE_REQUIRED'
          : /cookie|login|401|uifid/i.test(msg)
            ? 'E_COOKIE_EXPIRED'
            : 'E_SPIDER_RISK'
        return { status: 'failed', code, at: now() }
      }
    },

    subscribe(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },

    push,
  }

  return {
    channel,
    stats: () => ({
      frames,
      dropped: 0,
      connections: connected ? 1 : 0,
      byChannel: { spider: frames },
    }),
    async close() {
      closed = true
      if (sseTimer) {
        clearTimeout(sseTimer)
        sseTimer = undefined
      }
      sseAbort?.abort()
      await sseReader?.cancel().catch(() => {})
      handlers.clear()
    },
  }
}
