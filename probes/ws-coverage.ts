/**
 * WS 覆盖率探针（V12 剩余部分 / V4 / V2 / V9 的取证工具）。
 *
 * 用法（目标机上，浏览器已登录）：
 *   node --experimental-strip-types probes/ws-coverage.ts \
 *     --endpoint http://127.0.0.1:9222 --url https://www.douyin.com/chat --seconds 60
 *
 * 它只做观察：连 CDP、开 Network 域、按 URL 统计帧。
 * 输出里会给出「哪些端点有帧、多少、是文本还是二进制」，用于判断
 * 私信/群聊/评论通知/@ 通知各自走哪条连接。
 */
import { CdpClient } from '../src/channel/cdp/client.ts'
import { WsObserver, type WsFrame } from '../src/channel/cdp/ws-observer.ts'

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

async function main(): Promise<void> {
  const endpoint = arg('endpoint', 'http://127.0.0.1:9222')!
  const url = arg('url')
  const targetUrl = arg('target-url')
  const seconds = Number(arg('seconds', '60'))

  const { client, target } = await CdpClient.connect(endpoint, { targetUrlIncludes: targetUrl })
  const byUrl = new Map<string, { frames: number; received: number; sent: number; json: number; binary: number; sample: string[] }>()

  const obs = new WsObserver(client, {
    hostFilter: () => true, // 采集阶段不预设域名，交给报告分类
    onFrame: (f: WsFrame) => {
      const key = f.url
      const slot = byUrl.get(key) ?? { frames: 0, received: 0, sent: 0, json: 0, binary: 0, sample: [] }
      slot.frames += 1
      if (f.direction === 'received') slot.received += 1
      else slot.sent += 1
      if (f.parsed === 'json') slot.json += 1
      if (f.parsed === 'binary-unparsed') slot.binary += 1
      if (slot.sample.length < 3 && f.parsed === 'json') slot.sample.push(f.payload.slice(0, 160))
      byUrl.set(key, slot)
    },
  })

  await obs.start()
  await client.send('Page.enable', {})
  if (url) await client.send('Page.navigate', { url })

  console.log(`[probe] 观察 ${seconds}s，起点 target=${target.id}${url ? ` → ${url}` : ''}`)
  console.log('[probe] 现在请手动操作：进私信、进群、发一条评论、触发一次通知。')

  await new Promise((r) => setTimeout(r, seconds * 1000))

  const report = {
    endpoint,
    startedAt: new Date().toISOString(),
    seconds,
    stats: obs.stats(),
    endpoints: [...byUrl.entries()].map(([u, s]) => ({
      url: u,
      // 只给域名+路径前缀，避免把 query 里的敏感参数写进日志
      urlShort: (() => {
        try {
          const uu = new URL(u)
          return `${uu.protocol}//${uu.host}${uu.pathname}`
        } catch {
          return u.slice(0, 80)
        }
      })(),
      ...s,
      // 样本里可能有用户内容：默认只给 160 字符，落盘前自行判断
      sample: s.sample.map((x) => x.replace(/[0-9a-f]{32,}/gi, '<hash>')),
    })),
    hint:
      byUrl.size === 0
        ? '没有任何帧：可能页面未建立 WS（纯 HTTP 轮询），或 CDP 连的不是当前活跃 target。'
        : '如果有大量 binary-unparsed，说明帧是 protobuf/加密，业务必须回退 DOM/轮询。',
  }

  console.log(JSON.stringify(report, null, 2))
  obs.stop()
  client.close()
}

main().catch((e) => {
  console.error(JSON.stringify({ verdict: 'probe_failed', error: (e as Error).message }, null, 2))
  process.exitCode = 1
})
