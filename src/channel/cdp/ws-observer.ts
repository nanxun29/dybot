import type { CdpEvent } from './client.ts'
import { classifyWsUrl, isDouyinUrl, type WsChannel } from './ws-urls.ts'

export type WsDirection = 'received' | 'sent'

export interface WsFrame {
  requestId: string
  url: string
  channel: WsChannel
  direction: WsDirection
  opcode: number
  /** UTF-8 文本（opcode=1）或 base64（opcode=2） */
  payload: string
  bytes: number
  at: number
  /** 解析结果：json 可结构化，binary 只能标记为未解析 */
  parsed: 'json' | 'text' | 'binary-unparsed'
  json?: unknown
}

export interface WsObserverOptions {
  /** 只看这些主机（默认 douyin.com 及其子域） */
  hostFilter?: (url: string) => boolean
  maxPayloadBytes?: number
  maxFramesPerSecond?: number
  onFrame: (frame: WsFrame) => void
  onEvent?: (e: WsObserverEvent) => void
  now?: () => number
}

export interface WsObserverEvent {
  kind: 'created' | 'closed' | 'dropped' | 'error'
  requestId?: string
  url?: string
  reason?: string
  at: number
}

export interface CdpLike {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  on: (listener: (e: CdpEvent) => void) => () => void
}

interface Conn {
  url: string
  channel: WsChannel
}

const DEFAULT_MAX_PAYLOAD = 256 * 1024
const DEFAULT_MAX_FPS = 120

/**
 * 被动监听浏览器**已经建立**的 WebSocket 连接。
 *
 * 只用 CDP 原生 Network 事件，不注入脚本、不包装页面的 WebSocket 构造函数、
 * 不改 send 方法——这是「观察」而不是「改造」。
 *
 * 覆盖事件（D1 修正后要求逐一验证）：
 *   Network.webSocketCreated / webSocketFrameReceived
 *   Network.webSocketFrameSent  / webSocketClosed / webSocketFrameError
 */
export class WsObserver {
  private readonly client: CdpLike
  private readonly opts: Required<Pick<WsObserverOptions, 'maxPayloadBytes' | 'maxFramesPerSecond' | 'now'>> &
    WsObserverOptions
  private readonly conns = new Map<string, Conn>()
  private off: (() => void) | undefined
  private windowStart = 0
  private windowCount = 0
  private counters = { frames: 0, dropped: 0, byChannel: {} as Record<string, number> }

  constructor(client: CdpLike, opts: WsObserverOptions) {
    this.client = client
    this.opts = {
      maxPayloadBytes: opts.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD,
      maxFramesPerSecond: opts.maxFramesPerSecond ?? DEFAULT_MAX_FPS,
      now: opts.now ?? (() => Date.now()),
      ...opts,
    }
  }

  async start(): Promise<void> {
    await this.client.send('Network.enable', { maxTotalBufferSize: 100 * 1024 * 1024 })
    this.off = this.client.on((e) => this.handle(e))
  }

  stop(): void {
    this.off?.()
    this.off = undefined
    this.conns.clear()
  }

  stats(): { frames: number; dropped: number; byChannel: Record<string, number>; connections: number } {
    return { ...this.counters, connections: this.conns.size }
  }

  private emit(e: WsObserverEvent): void {
    this.opts.onEvent?.(e)
  }

  private allowRate(now: number): boolean {
    if (now - this.windowStart >= 1000) {
      this.windowStart = now
      this.windowCount = 0
    }
    this.windowCount += 1
    return this.windowCount <= this.opts.maxFramesPerSecond
  }

  private handle(e: CdpEvent): void {
    const now = this.opts.now()
    switch (e.method) {
      case 'Network.webSocketCreated': {
        const requestId = String(e.params.requestId ?? '')
        const url = String(e.params.url ?? '')
        if (!requestId) return
        const hostOk = (this.opts.hostFilter ?? isDouyinUrl)(url)
        if (!hostOk) return
        const { channel } = classifyWsUrl(url)
        this.conns.set(requestId, { url, channel })
        this.emit({ kind: 'created', requestId, url, at: now })
        return
      }
      case 'Network.webSocketFrameReceived':
      case 'Network.webSocketFrameSent': {
        const direction: WsDirection = e.method.endsWith('Received') ? 'received' : 'sent'
        this.onFrame(e.params, direction, now)
        return
      }
      case 'Network.webSocketClosed': {
        const requestId = String(e.params.requestId ?? '')
        const conn = this.conns.get(requestId)
        this.conns.delete(requestId)
        this.emit({ kind: 'closed', requestId, url: conn?.url, at: now })
        return
      }
      case 'Network.webSocketFrameError': {
        this.emit({
          kind: 'error',
          requestId: String(e.params.requestId ?? ''),
          reason: String(e.params.errorMessage ?? 'unknown'),
          at: now,
        })
        return
      }
      default:
        return
    }
  }

  private onFrame(params: Record<string, unknown>, direction: WsDirection, now: number): void {
    const requestId = String(params.requestId ?? '')
    const conn = this.conns.get(requestId)
    if (!conn) return // 不在关注列表里的连接直接忽略

    const response = (params.response ?? {}) as { opcode?: number; payloadData?: string }
    const opcode = Number(response.opcode ?? 1)
    const payload = String(response.payloadData ?? '')
    const bytes = Buffer.byteLength(payload, opcode === 1 ? 'utf8' : 'base64')

    if (bytes > this.opts.maxPayloadBytes) {
      this.counters.dropped += 1
      this.emit({ kind: 'dropped', requestId, url: conn.url, reason: `payload_too_large:${bytes}`, at: now })
      return
    }
    if (!this.allowRate(now)) {
      this.counters.dropped += 1
      this.emit({ kind: 'dropped', requestId, url: conn.url, reason: 'rate_limited', at: now })
      return
    }

    let parsed: WsFrame['parsed'] = opcode === 2 ? 'binary-unparsed' : 'text'
    let json: unknown
    if (opcode === 1) {
      try {
        json = JSON.parse(payload)
        parsed = 'json'
      } catch {
        parsed = 'text'
      }
    }

    this.counters.frames += 1
    this.counters.byChannel[conn.channel] = (this.counters.byChannel[conn.channel] ?? 0) + 1

    this.opts.onFrame({
      requestId,
      url: conn.url,
      channel: conn.channel,
      direction,
      opcode,
      payload,
      bytes,
      at: now,
      parsed,
      json,
    })
  }
}
