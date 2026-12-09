import { readFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script, createContext } from 'node:vm'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { cdpVersion, resolveCdpEndpoint, rewriteCdpWebSocketUrl } from '../cdp/client.ts'

export type PageRole = 'main' | 'notify' | 'dm'
export type JsonObject = Record<string, any>
const sourceFile = fileURLToPath(new URL('../../../vendor/dsh-douyin/bridge/cdp-bridge.js', import.meta.url))
const localRequire = createRequire(import.meta.url)
const roles: PageRole[] = ['main', 'notify', 'dm']

export interface FullBridge {
  request(payload: JsonObject): Promise<JsonObject>
  page(role: PageRole): Promise<Page>
  methods: readonly string[]
  commands: readonly string[]
  close(): Promise<void>
}

/** Original upstream dispatcher, without its SSH, process entrypoint or browser launcher.
 * All command bodies are evaluated unchanged. The shim supplies our managed CDP connection.
 */
export async function createFullBridge(options: { endpoint: string; role: 'owner' | 'avatar'; directory: string }): Promise<FullBridge> {
  const directory = resolve(options.directory)
  mkdirSync(directory, { recursive: true })
  const endpoint = await resolveCdpEndpoint(options.endpoint)
  const version = await cdpVersion(endpoint)
  if (!version.webSocketDebuggerUrl) throw Error('CDP browser WebSocket endpoint missing')
  const websocket = rewriteCdpWebSocketUrl(version.webSocketDebuggerUrl, endpoint)
  const pageMap = new Map<PageRole, Page>()
  const created = new Set<Page>()
  const wrapped = new WeakMap<Page, Page>()
  const intervals = new Set<ReturnType<typeof setInterval>>()
  let browser: Browser | undefined
  let closed = false
  let closePromise: Promise<void> | undefined
  const label = (role: PageRole) => `dybot:${options.role}:${role}`

  const wrapPage = (page: Page, role: PageRole): Page => {
    const cached = wrapped.get(page)
    if (cached) return cached
    const proxy = new Proxy(page, {
    get(target, key) {
      if (key === 'goto') return async (url: string, config?: JsonObject) => {
        // A profile's existing DM page is not reloaded when reattaching.
        const current = new URL(target.url(), 'https://www.douyin.com')
        const next = new URL(url, current)
        let result = null
        if (current.href !== next.href) result = await target.goto(url, config)
        await target.evaluate(value => { (globalThis as unknown as { name: string }).name = value }, label(role))
        return result
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    })
    wrapped.set(page, proxy)
    return proxy
  }

  const connect = async () => {
    if (closed) throw Error('Upstream browser bridge disposed')
    browser = await chromium.connectOverCDP(websocket, { timeout: 20_000 })
    const context = browser.contexts()[0]
    if (!context) throw Error('Managed browser default context missing')
    const existing = context.pages()
    for (const page of existing) {
      const name = await page.evaluate(() => (globalThis as unknown as { name: string }).name).catch(() => '')
      const role = roles.find(value => name === label(value))
      if (role) {
        if (pageMap.has(role)) throw Error(`Duplicate managed ${role} page`)
        pageMap.set(role, page)
      }
    }
    // Adopt the existing logged-in DM tab; it remains open on plugin shutdown.
    if (!pageMap.has('dm')) {
      const candidates = existing.filter(page => /^https:\/\/www\.douyin\.com\/chat(?:[?#]|$)/.test(page.url()))
      if (candidates.length === 1) pageMap.set('dm', candidates[0])
    }
    for (const role of roles) {
      let page = pageMap.get(role)
      if (!page || page.isClosed()) {
        if (role === 'main') page = existing.find(candidate => ![...pageMap.values()].includes(candidate) && /^https:\/\/www\.douyin\.com\//.test(candidate.url()))
        if (!page) { page = await context.newPage(); created.add(page) }
        pageMap.set(role, page)
      }
      // 闲置的 main/notify 页若停在自动播放视频流/直播间，启动接管时先停靠到轻量的 /user/self
      if ((role === 'main' || role === 'notify') && /(?:[?&]recommend=1|\/root\/live\/|^https:\/\/(?:www\.)?douyin\.com\/?$)/.test(page.url())) {
        await page.goto('https://www.douyin.com/user/self', { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {})
      }
      await page.evaluate(value => { (globalThis as unknown as { name: string }).name = value }, label(role))
    }
    let pageNumber = 0
    const proxyContext = new Proxy(context, {
      get(target, key) {
        if (key === 'pages') return () => [
          ...roles.map(role => wrapPage(pageMap.get(role)!, role)),
        ]
        if (key === 'newPage') return async () => {
          const role = (['notify', 'dm'] as PageRole[])[pageNumber++]
          if (role) return wrapPage(pageMap.get(role)!, role)
          const page = await target.newPage(); created.add(page); return page
        }
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    return new Proxy(browser, {
      get(target, key) {
        if (key === 'contexts') return () => [proxyContext]
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  const moduleObject: { exports: any } = { exports: {} }
  const requireShim = Object.assign((specifier: string) => {
    if (specifier === '/persistent/pw/node_modules/playwright') return { chromium: { connectOverCDP: connect } }
    if (specifier === 'node:child_process') return { spawn() { throw Object.assign(Error('Managed sidecar unavailable; bridge cannot launch a second browser'), { code: 'E_NO_CDP' }) } }
    return localRequire(specifier)
  }, { main: undefined })
  const context = createContext({
    require: requireShim, module: moduleObject, exports: moduleObject.exports,
    __filename: sourceFile, __dirname: dirname(sourceFile),
    Buffer, URL, AbortSignal, AbortController, TextEncoder, TextDecoder, console,
    process: { pid: process.pid, platform: process.platform, env: {
      CDP_BASE: directory, CHROME_PROFILE: join(directory, 'unused-profile'),
      START_URL: 'https://www.douyin.com/user/self',
      NOTIFY_URL: 'https://www.douyin.com/user/self', DM_URL: 'https://www.douyin.com/chat',
      DOUYIN_NOTIFY_LIGHT: '0',
    }, on() {}, stderr: { write() {} }, exit() { throw Error('Upstream attempted process exit') } },
    fetch: (url: string | URL, init?: RequestInit) => {
      const value = String(url)
      return fetch(value.startsWith('http://127.0.0.1:9222/') ? `${endpoint}${value.slice('http://127.0.0.1:9222'.length)}` : value, init)
    },
    setTimeout, clearTimeout,
    setInterval: (callback: (...args: any[]) => void, ms: number) => { const timer = setInterval(callback, ms); timer.unref(); intervals.add(timer); return timer },
    clearInterval: (timer: ReturnType<typeof setInterval>) => { clearInterval(timer); intervals.delete(timer) },
  })
  // Deliberately append exports: no upstream source statements are edited or removed.
  const source = readFileSync(sourceFile, 'utf8') + '\nmodule.exports.dybot = { dispatch, enqueue, ensureRolePage, stopBrowser, COMMANDS };\n'
  new Script(source, { filename: sourceFile }).runInContext(context)
  const original = moduleObject.exports.dybot
  const request = (payload: JsonObject) => {
    if (closed) return Promise.reject(Error('Upstream browser bridge disposed'))
    return original.enqueue(async () => {
      const result = await original.dispatch(payload)
      if (payload.cmd === 'click' && result.ok === true && (payload.role === 'dm' || payload.pageRole === 'dm') && String(payload.selector ?? '').includes('conversation-item')) {
        // 新版抖音会话列表行绑定 onMouseDown；后台页普通 click 未触发切换时在薄适配层补发同一 DOM 事件并等会话切换。
        const page = await original.ensureRolePage('dm')
        const nth = Number.isInteger(payload.nth) ? Number(payload.nth) : 0
        await page.evaluate(`((index) => {
          const rows = [...document.querySelectorAll('[data-e2e="conversation-item"]')];
          const row = rows[index];
          if (!row) return;
          const fKey = Object.keys(row).find((k) => k.startsWith('__reactFiber$'));
          let fiber = fKey ? row[fKey] : null;
          let targetId = row.getAttribute('data-conversation-id') || row.getAttribute('data-id') || '';
          for (let d = 0; fiber && d < 8 && !targetId; d++, fiber = fiber.return) {
            if (fiber.memoizedProps && fiber.memoizedProps.conversation && fiber.memoizedProps.conversation.id) {
              targetId = String(fiber.memoizedProps.conversation.id);
            }
          }
          if (targetId && window.conversationStore && window.conversationStore.curConversationId !== targetId) {
            row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, buttons: 1 }));
          }
        })(${nth})`).catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, 350))
      }
      if (payload.cmd === 'click' && result.ok === true && (payload.role === 'dm' || payload.pageRole === 'dm') && String(payload.selector ?? '').includes('e2e-send-msg-btn')) {
        // 后台页下 Playwright 点击 SVG 发送按钮可能未触发 React onClick；
        // 等待 250ms 后仅当输入框仍留有未清空草稿时补发一次冒泡 click，绝不对已清空的输入框重复提交。
        await new Promise((resolve) => setTimeout(resolve, 250))
        const page = await original.ensureRolePage('dm')
        await page.evaluate(`(() => {
          const box = document.querySelector('[data-slate-editor="true"],[contenteditable="true"]');
          const remain = ((box && (box.value || box.innerText)) || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim();
          if (!remain) return false;
          const btn = document.querySelector('.e2e-send-msg-btn');
          if (!btn) return false;
          if (typeof btn.click === 'function') btn.click();
          else btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return true;
        })()`).catch(() => {})
      }
      if (payload.cmd === 'type' && result.ok === true) {
        // The original SSH transport naturally crossed rendering ticks; a local bridge
        // must explicitly wait for the editor model before reading submit-button state.
        const page = await original.ensureRolePage(payload.role ?? payload.pageRole ?? 'main')
        // Background tabs may suspend rAF. Host time stays bounded and the original
        // service subsequently verifies both draft text and submit-button state.
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      return result
    }) as Promise<JsonObject>
  }
  const close = () => closePromise ??= (async () => {
    closed = true
    for (const timer of intervals) clearInterval(timer)
    intervals.clear()
    // Close only pages created by this integration, never the pre-existing logged-in tab.
    await Promise.allSettled([...created].map(page => page.close()))
    await original.stopBrowser()
  })()
  try {
    // Activates the original role initialization and all original command handlers.
    const ready = await request({ cmd: 'url', role: 'dm' })
    if (ready.ok !== true) throw Error(`Upstream bridge startup failed: ${ready.code ?? ready.error}`)
  } catch (error) { await close(); throw error }
  return {
    request, close, methods: [], commands: Object.freeze([...original.COMMANDS]),
    async page(role) {
      if (closed) throw Error('Upstream bridge disposed')
      let p = pageMap.get(role)
      if (!p || p.isClosed()) {
        const ctx = browser?.contexts()[0]
        if (ctx) {
          const used = new Set([...pageMap.values()].filter((x) => x && !x.isClosed()))
          const unclaimed = ctx.pages().find((cand) => !cand.isClosed() && !used.has(cand) && /^https:\/\/(?:www\.)?douyin\.com\//.test(cand.url()))
          p = unclaimed ?? await original.ensureRolePage(role)
          if (!p || p.isClosed()) {
            p = await ctx.newPage()
            created.add(p)
          }
          pageMap.set(role, p)
          await p.evaluate((value) => { (globalThis as unknown as { name: string }).name = value }, label(role)).catch(() => {})
          return wrapPage(p, role)
        }
      }
      return original.ensureRolePage(role)
    },
  }
}
