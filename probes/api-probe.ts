/**
 * 真实接口探针（不需要登录，用公开页面拿一个作品再调评论接口）。
 *
 * 目的：验证「参考实现里的接口路径与参数」在我们自己的环境里是否真的返回 JSON，
 * 而不是只在单测里对着假数据通过。
 *
 * 用法：node --experimental-strip-types probes/api-probe.ts
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CdpClient, cdpVersion } from '../src/channel/cdp/client.ts'
import { createPageOps } from '../src/channel/browser-adapter.ts'
import { createDouyinApi } from '../src/channel/douyin-api.ts'

function findBrowser(): string {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH
  const c =
    process.platform === 'win32'
      ? [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        ]
      : ['/usr/bin/chromium', '/usr/bin/google-chrome']
  const hit = c.find((p) => existsSync(p))
  if (!hit) throw new Error('找不到 Chrome')
  return hit
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitCdp(port: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const v = await cdpVersion(`http://127.0.0.1:${port}`)
      if (v.Browser) return
    } catch {
      /* 继续等 */
    }
    await sleep(300)
  }
  throw new Error('CDP 未就绪')
}

async function main(): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'dy-api-probe-'))
  const port = 9700 + Math.floor(Math.random() * 200)
  let chrome: ChildProcess | undefined
  const report: Record<string, unknown> = {}

  try {
    chrome = spawn(
      findBrowser(),
      [
        '--headless=new',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--lang=zh-CN',
        'about:blank',
      ],
      { stdio: 'ignore' },
    )
    await waitCdp(port)
    const { client } = await CdpClient.connect(`http://127.0.0.1:${port}`)
    const page = createPageOps(client)

    await client.send('Page.enable', {})
    await page.navigate('https://www.douyin.com/')
    await sleep(6000)

    // 从首页找一个作品 id（匿名首页可能只有推荐卡片）
    const found = (await page.eval(`(() => {
      const links = [...document.querySelectorAll('a[href*="/video/"]')].map((a) => a.href);
      const m = links.map((h) => (h.match(/\\/video\\/(\\d{6,})/) || [])[1]).filter(Boolean);
      return JSON.stringify({ ok: true, count: m.length, first: m[0] || '', title: document.title, url: location.href });
    })()`)) as { count?: number; first?: string; title?: string; url?: string }

    report.homepage = { count: found.count ?? 0, title: found.title, url: found.url }
    const awemeId = found.first
    if (!awemeId) {
      report.verdict = 'no_public_video_found'
      report.note = '匿名首页没暴露 video 链接（可能需要登录或被反爬拦截），无法继续调用评论接口'
      console.log(JSON.stringify(report, null, 2))
      return
    }

    await page.navigate(`https://www.douyin.com/video/${awemeId}`)
    await sleep(5000)

    const api = createDouyinApi(page)
    try {
      const detail = await api.awemeDetail(awemeId)
      report.aweme = { id: detail.awemeId, desc: detail.desc.slice(0, 60), hasVideoUrl: Boolean(detail.videoUrl), durationMs: detail.durationMs }
    } catch (e) {
      report.awemeError = { code: (e as { code?: string }).code, message: (e as Error).message.slice(0, 160) }
    }

    try {
      const comments = await api.commentList({ awemeId, count: 10 })
      report.comments = {
        count: comments.length,
        sample: comments.slice(0, 2).map((c) => ({ cid: c.cid, text: c.text.slice(0, 40), uid: c.uid, mentions: c.mentionUids })),
      }
    } catch (e) {
      report.commentsError = { code: (e as { code?: string }).code, message: (e as Error).message.slice(0, 160) }
    }

    report.verdict =
      report.comments && (report.comments as { count: number }).count > 0
        ? '接口在未登录环境可用（真实返回 JSON 与评论）'
        : '接口未返回可用数据（见上面的 error/空结果）'

    client.close()
  } finally {
    chrome?.kill()
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      /* Windows 占用 */
    }
  }
  console.log(JSON.stringify(report, null, 2))
}

main().catch((e) => {
  console.error(JSON.stringify({ verdict: 'probe_failed', error: (e as Error).message }, null, 2))
  process.exitCode = 1
})
