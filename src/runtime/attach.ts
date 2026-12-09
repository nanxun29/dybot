import { CdpClient } from '../channel/cdp/client.ts'
import { WsObserver } from '../channel/cdp/ws-observer.ts'
import { createBrowserChannel, createPageOps } from '../channel/browser-adapter.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Runner } from '../media/frames.ts'

/**
 * 把真实浏览器通道接到运行时上（P2 的装配入口）。
 *
 * 诚实说明：WS 帧到业务的映射需要先跑 `probes/ws-coverage.ts` 拿到真实端点，
 * 所以这里只做三件事：连 CDP、建通道、挂观察器统计帧；**不做猜测性解析**。
 */
export interface AttachOptions {
  role: 'owner' | 'avatar'
  endpoint: string
  backend?: 'upstream' | 'legacy'
  directory?: string
  ownerName?: string
  upstreamConfig?: Record<string, unknown>
  framesDir?: string
  maxVideoDurationSeconds?: number
  frameRunner?: Runner
  /** 观察到的 WS 帧回调（默认只计数） */
  onFrame?: (frame: { url: string; direction: string; parsed: string; bytes: number }) => void
}

export interface Attached {
  role: 'owner' | 'avatar'
  channel: ReturnType<typeof createBrowserChannel>
  observer: Pick<WsObserver, 'stats'>
  close: () => void | Promise<void>
}

export async function attachBrowser(opts: AttachOptions): Promise<Attached> {
  const backend = opts.backend ?? process.env.DYBO_BROWSER_BACKEND ?? 'upstream'
  if (backend !== 'upstream' && backend !== 'legacy') throw Error('DYBO_BROWSER_BACKEND must be upstream or legacy')
  if (backend === 'legacy') return attachLegacyBrowser(opts)
  const { createUpstreamChannel } = await import('../channel/upstream/channel.ts')
  const upstreamConfig = opts.upstreamConfig ?? JSON.parse(process.env.DYBO_UPSTREAM_CONFIG ?? '{}')
  if (!upstreamConfig || typeof upstreamConfig !== 'object' || Array.isArray(upstreamConfig)) throw Error('DYBO_UPSTREAM_CONFIG must be a JSON object')
  const full = await createUpstreamChannel({ ...opts, upstreamConfig, directory: opts.directory ?? join(tmpdir(), 'dybot-upstream', String(process.pid), opts.role) })
  const observers: WsObserver[] = []
  const sessions: Array<{ detach(): Promise<void> }> = []
  try {
    for (const role of ['main', 'notify', 'dm'] as const) {
      const page = await full.upstream.page(role)
      const session = await page.context().newCDPSession(page)
      sessions.push(session)
      const observer = new WsObserver({
        send: (method, params) => session.send(method as any, params as any),
        on(listener) {
          const methods = ['Network.webSocketCreated', 'Network.webSocketFrameReceived', 'Network.webSocketFrameSent', 'Network.webSocketClosed', 'Network.webSocketFrameError']
          const handlers = methods.map(method => {
            const handler = (params: Record<string, unknown>) => listener({ method, params })
            session.on(method as any, handler)
            return { method, handler }
          })
          return () => { for (const { method, handler } of handlers) session.off(method as any, handler) }
        },
      }, { onFrame: frame => opts.onFrame?.({ url: frame.url, direction: frame.direction, parsed: frame.parsed, bytes: frame.bytes }) })
      await observer.start()
      observers.push(observer)
    }
    let closing: Promise<void> | undefined
    return {
      role: opts.role, channel: full.channel,
      observer: { stats() {
        const total = { frames: 0, dropped: 0, connections: 0, byChannel: {} as Record<string, number> }
        for (const observer of observers) {
          const stat = observer.stats()
          total.frames += stat.frames; total.dropped += stat.dropped; total.connections += stat.connections
          for (const [channel, count] of Object.entries(stat.byChannel)) total.byChannel[channel] = (total.byChannel[channel] ?? 0) + count
        }
        return total
      } },
      close() { return closing ??= (async () => {
        for (const observer of observers) observer.stop()
        await Promise.allSettled(sessions.map(session => session.detach()))
        await full.close()
      })() },
    }
  } catch (error) {
    for (const observer of observers) observer.stop()
    await Promise.allSettled(sessions.map(session => session.detach()))
    await full.close()
    throw error
  }
}

async function attachLegacyBrowser(opts: AttachOptions): Promise<Attached> {
  const { client } = await CdpClient.connect(opts.endpoint)
  const page = createPageOps(client)
  const channel = createBrowserChannel({
    role: opts.role,
    page,
    framesDir: opts.framesDir,
    maxVideoDurationSeconds: opts.maxVideoDurationSeconds,
    frameRunner: opts.frameRunner,
  })
  const observer = new WsObserver(client, {
    onFrame: (f) => opts.onFrame?.({ url: f.url, direction: f.direction, parsed: f.parsed, bytes: f.bytes }),
  })
  try { await observer.start() } catch (error) { observer.stop(); client.close(); throw error }
  return {
    role: opts.role,
    channel,
    observer,
    close: () => {
      observer.stop()
      client.close()
    },
  }
}
