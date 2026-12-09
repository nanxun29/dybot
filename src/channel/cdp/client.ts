/**
 * 极简 CDP 客户端：只用 Node 内置 WebSocket，不引入 puppeteer/playwright。
 * 只做三件事：连上某个已打开的 target、发命令、收事件。
 */
import { lookup } from 'node:dns/promises'

export interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: { code: number; message: string }
  sessionId?: string
}

export interface CdpEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

type Listener = (e: CdpEvent) => void

export interface CdpTarget {
  id: string
  type: string
  url: string
  title?: string
  webSocketDebuggerUrl: string
}

export class CdpError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
    this.name = 'CdpError'
  }
}

export class CdpClient {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: Timer }>()
  private listeners = new Set<Listener>()
  private closed = false

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener('message', (ev: MessageEvent) => this.onMessage(String(ev.data)))
    ws.addEventListener('close', () => {
      this.closed = true
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new CdpError('E_CDP_CLOSED', 'CDP 连接已关闭'))
      }
      this.pending.clear()
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** 连接 http://host:port 上匹配的 page target；没有就新建一个 */
  static async connect(
    endpoint: string,
    options: number | { timeoutMs?: number; targetUrlIncludes?: string } = 10_000,
  ): Promise<{ client: CdpClient; target: CdpTarget }> {
    const timeoutMs = typeof options === 'number' ? options : (options.timeoutMs ?? 10_000)
    const targetUrlIncludes = typeof options === 'number' ? undefined : options.targetUrlIncludes
    const base = await resolveEndpoint(endpoint)
    const target = await pickPageTarget(base, timeoutMs, targetUrlIncludes)
    const wsUrl = rewriteWsUrl(target.webSocketDebuggerUrl, base)
    const ws = new WebSocket(wsUrl)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* may still be connecting */ }
        reject(new CdpError('E_CDP_TIMEOUT', 'CDP WebSocket 连接超时'))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new CdpError('E_CDP_CONNECT', 'CDP WebSocket 连接失败'))
      })
    })
    return { client: new CdpClient(ws), target }
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError('E_CDP_CLOSED', 'CDP 连接已关闭'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CdpError('E_CDP_TIMEOUT', `CDP 命令超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  close(): void {
    this.closed = true
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new CdpError('E_CDP_CLOSED', 'CDP 连接已关闭'))
    }
    this.pending.clear()
    this.listeners.clear()
    try {
      this.ws.close()
    } catch {
      /* 已关闭 */
    }
  }

  private onMessage(raw: string): void {
    let msg: CdpMessage
    try {
      msg = JSON.parse(raw) as CdpMessage
    } catch {
      return
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(new CdpError(`E_CDP_${msg.error.code}`, msg.error.message))
      else p.resolve(msg.result ?? {})
      return
    }
    if (msg.method) {
      const e: CdpEvent = { method: msg.method, params: msg.params ?? {}, sessionId: msg.sessionId }
      for (const l of this.listeners) {
        try {
          l(e)
        } catch {
          /* 监听器异常不影响其它监听器 */
        }
      }
    }
  }
}

type Timer = ReturnType<typeof setTimeout>

/**
 * 把 CDP endpoint 解析为「用 IP 访问」的形式。
 *
 * Chrome 的 CDP HTTP 端点（/json/version、/json/list 等）会拒绝 Host header
 * 不是 IP 或 localhost 的请求（DNS rebinding 防护，Chrome 66 起）。在容器网络里
 * 常以 `http://browser-owner:9222` 这种服务名访问，Node fetch 会带上
 * `Host: browser-owner:9222`，从而被 Chrome 返回 500。
 *
 * 这里把 hostname 预解析成 IPv4 地址再发请求，绕开该限制；同时对已经是 IP /
 * localhost 的 endpoint 原样放行。
 */
async function resolveEndpoint(endpoint: string): Promise<string> {
  const base = endpoint.replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(base)
  } catch {
    return base // 非法 URL 交给下游报错
  }
  const host = url.hostname
  // 已经是 IPv4 / IPv6 / localhost 的无需解析
  if (host === 'localhost' || host === '::1' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
    return base
  }
  try {
    const { address } = await lookup(host, { family: 4 })
    url.hostname = address
    return url.toString().replace(/\/$/, '')
  } catch {
    return base // 解析失败则原样返回，交由下游报连接错误
  }
}

/**
 * Chrome 返回的 webSocketDebuggerUrl 使用它自己监听的地址（通常是 127.0.0.1）。
 * 在容器网络里，客户端拿到的 127.0.0.1 指向自己而非浏览器，必须替换成 endpoint 的实际 host。
 */
function rewriteWsUrl(wsUrl: string, resolvedEndpoint: string): string {
  try {
    const target = new URL(wsUrl)
    const base = new URL(resolvedEndpoint)
    // 只有当 ws URL 是回环地址时才改写，避免误改真实公网地址
    if (target.hostname === '127.0.0.1' || target.hostname === 'localhost' || target.hostname === '::1') {
      target.hostname = base.hostname
      target.port = base.port || target.port
    }
    return target.toString()
  } catch {
    return wsUrl
  }
}

async function pickPageTarget(endpoint: string, timeoutMs: number, targetUrlIncludes?: string): Promise<CdpTarget> {
  const list = (await httpJson(`${endpoint}/json/list`, timeoutMs)) as CdpTarget[]
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (targetUrlIncludes) {
    const matched = pages.find((t) => t.url.includes(targetUrlIncludes))
    if (matched) return matched
  }
  if (pages[0]) return pages[0]
  // 没有页面就开一个空白页
  const created = (await httpJson(`${endpoint}/json/new?about:blank`, timeoutMs, 'PUT')) as CdpTarget
  if (!created?.webSocketDebuggerUrl) throw new CdpError('E_NO_TARGET', 'CDP 端点没有可用的 page target')
  return created
}

async function httpJson(url: string, timeoutMs: number, method = 'GET'): Promise<unknown> {
  const res = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new CdpError('E_CDP_HTTP', `CDP HTTP ${res.status}: ${url}`)
  return res.json()
}

export async function cdpVersion(endpoint: string, timeoutMs = 5000): Promise<{ Browser?: string; webSocketDebuggerUrl?: string }> {
  const base = await resolveEndpoint(endpoint)
  return (await httpJson(`${base}/json/version`, timeoutMs)) as {
    Browser?: string
    webSocketDebuggerUrl?: string
  }
}

export { resolveEndpoint as resolveCdpEndpoint, rewriteWsUrl as rewriteCdpWebSocketUrl }
