/**
 * 极简 CDP 客户端：只用 Node 内置 WebSocket，不引入 puppeteer/playwright。
 * 只做三件事：连上某个已打开的 target、发命令、收事件。
 */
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

  /** 连接 http://host:port 上第一个 page target；没有就新建一个 */
  static async connect(endpoint: string, timeoutMs = 10_000): Promise<{ client: CdpClient; target: CdpTarget }> {
    const base = endpoint.replace(/\/+$/, '')
    const target = await pickPageTarget(base, timeoutMs)
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new CdpError('E_CDP_TIMEOUT', 'CDP WebSocket 连接超时')), timeoutMs)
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

async function pickPageTarget(endpoint: string, timeoutMs: number): Promise<CdpTarget> {
  const list = (await httpJson(`${endpoint}/json/list`, timeoutMs)) as CdpTarget[]
  const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (page) return page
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
  return (await httpJson(`${endpoint.replace(/\/+$/, '')}/json/version`, timeoutMs)) as {
    Browser?: string
    webSocketDebuggerUrl?: string
  }
}
