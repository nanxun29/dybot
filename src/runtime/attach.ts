import { CdpClient } from '../channel/cdp/client.ts'
import { WsObserver } from '../channel/cdp/ws-observer.ts'
import { createBrowserChannel, createPageOps } from '../channel/browser-adapter.ts'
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
  framesDir?: string
  maxVideoDurationSeconds?: number
  frameRunner?: Runner
  /** 观察到的 WS 帧回调（默认只计数） */
  onFrame?: (frame: { url: string; direction: string; parsed: string; bytes: number }) => void
}

export interface Attached {
  role: 'owner' | 'avatar'
  channel: ReturnType<typeof createBrowserChannel>
  observer: WsObserver
  close: () => void
}

export async function attachBrowser(opts: AttachOptions): Promise<Attached> {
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
  await observer.start()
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
