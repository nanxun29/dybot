/**
 * V12 机制探针：用真实 Chromium 验证「CDP 原生 Network 事件能被动看到页面既有 WebSocket」。
 *
 * 它验证的是**机制**，不是抖音的帧格式：
 *   本地起一个 HTTP + WebSocket 服务 → Chrome 打开页面 → 页面自己建 WS →
 *   我们只用 Network.webSocketCreated / FrameReceived / FrameSent / Closed 观察。
 * 全程不注入脚本、不包装页面 WebSocket 构造函数、不改 send。
 *
 * 用法：node --experimental-strip-types probes/ws-cdp-probe.ts
 */
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { CdpClient, cdpVersion } from '../src/channel/cdp/client.ts'
import { WsObserver, type WsFrame } from '../src/channel/cdp/ws-observer.ts'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function findBrowser(): string {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH
  const c =
    process.platform === 'win32'
      ? [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        ]
      : ['/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser']
  const hit = c.find((p) => existsSync(p))
  if (!hit) throw new Error('找不到 Chrome/Chromium，可用 CHROME_PATH 指定')
  return hit
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>ws-probe</title>
<script>
  window.__probe = { opened: false, received: [] };
  const ws = new WebSocket('ws://' + location.host + '/ws');
  ws.onopen = () => { window.__probe.opened = true; ws.send(JSON.stringify({ hello: 1, from: 'page' })); };
  ws.onmessage = (e) => { window.__probe.received.push(e.data); };
</script>`

function encodeFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.from([0x81, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function decodeFrame(buf: Buffer): { text: string; rest: Buffer } | undefined {
  if (buf.length < 2) return undefined
  const masked = (buf[1]! & 0x80) !== 0
  let len = buf[1]! & 0x7f
  let offset = 2
  if (len === 126) {
    if (buf.length < 4) return undefined
    len = buf.readUInt16BE(2)
    offset = 4
  } else if (len === 127) {
    if (buf.length < 10) return undefined
    len = Number(buf.readBigUInt64BE(2))
    offset = 10
  }
  const maskLen = masked ? 4 : 0
  if (buf.length < offset + maskLen + len) return undefined
  const mask = masked ? buf.subarray(offset, offset + 4) : undefined
  const data = buf.subarray(offset + maskLen, offset + maskLen + len)
  if (mask) for (let i = 0; i < data.length; i += 1) data[i]! ^= mask[i % 4]!
  return { text: data.toString('utf8'), rest: buf.subarray(offset + maskLen + len) }
}

function startServer(): Promise<{ server: Server; port: number; sawClientFrame: () => string | undefined }> {
  let clientFrame: string | undefined
  const server = createServer((req: IncomingMessage, res) => {
    if (req.url === '/ws') return
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(PAGE)
  })

  server.on('upgrade', (req, socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write(
      ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '\r\n'].join(
        '\r\n',
      ),
    )
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const decoded = decodeFrame(buf)
        if (!decoded) break
        buf = decoded.rest
        clientFrame = decoded.text
        socket.write(encodeFrame(JSON.stringify({ echo: decoded.text, from: 'server' })))
      }
    })
    socket.on('error', () => undefined)
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ server, port, sawClientFrame: () => clientFrame })
    })
  })
}

async function waitForCdp(port: number, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const v = await cdpVersion(`http://127.0.0.1:${port}`)
      if (v.Browser) return v.Browser
    } catch (e) {
      lastError = (e as Error).message
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`CDP 未就绪：${lastError}`)
}

async function main(): Promise<void> {
  const browserPath = findBrowser()
  const { server, port, sawClientFrame } = await startServer()
  const profile = mkdtempSync(join(tmpdir(), 'dy-cdp-probe-'))
  const cdpPort = 9300 + Math.floor(Math.random() * 400)
  let chrome: ChildProcess | undefined

  const report: Record<string, unknown> = {
    browser: browserPath,
    httpPort: port,
    cdpPort,
    created: 0,
    frames: 0,
    received: 0,
    sent: 0,
    closed: 0,
    jsonParsed: 0,
    sample: [] as string[],
  }

  try {
    chrome = spawn(
      browserPath,
      [
        '--headless=new',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        'about:blank',
      ],
      { stdio: 'ignore', detached: false },
    )

    report.cdpBrowser = await waitForCdp(cdpPort)
    const { client, target } = await CdpClient.connect(`http://127.0.0.1:${cdpPort}`)
    report.target = { id: target.id, type: target.type }

    const seen: WsFrame[] = []
    const obs = new WsObserver(client, {
      hostFilter: () => true, // 探针监听本地服务，不限制域名
      onFrame: (f) => {
        seen.push(f)
        if (f.parsed === 'json') report.jsonParsed = Number(report.jsonParsed) + 1
        if (f.direction === 'received') report.received = Number(report.received) + 1
        else report.sent = Number(report.sent) + 1
        if ((report.sample as string[]).length < 3) (report.sample as string[]).push(`${f.direction}:${f.payload.slice(0, 80)}`)
      },
      onEvent: (e) => {
        if (e.kind === 'created') report.created = Number(report.created) + 1
        if (e.kind === 'closed') report.closed = Number(report.closed) + 1
      },
    })

    await obs.start()
    await client.send('Page.enable', {})
    await client.send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
    await new Promise((r) => setTimeout(r, 2500))

    const probeState = (await client.send('Runtime.evaluate', {
      expression: 'JSON.stringify(window.__probe || null)',
      returnByValue: true,
    })) as { result?: { value?: string } }

    report.frames = seen.length
    report.pageState = probeState.result?.value ?? null
    report.serverSawClientFrame = sawClientFrame() ?? null
    report.stats = obs.stats()
    report.verdict =
      Number(report.created) > 0 && Number(report.sent) > 0 && Number(report.received) > 0
        ? 'CDP 原生 Network 事件可以被动观测既有 WebSocket（机制可用）'
        : '未能观测到完整帧流'

    obs.stop()
    client.close()
  } finally {
    chrome?.kill()
    server.close()
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      /* Windows 上偶尔占用，忽略 */
    }
  }

  console.log(JSON.stringify(report, null, 2))
}

main().catch((e) => {
  console.error(JSON.stringify({ verdict: 'probe_failed', error: (e as Error).message }, null, 2))
  process.exitCode = 1
})
