import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FullBridge, JsonObject, PageRole } from './bridge-runtime.ts'
import { createFullBridge } from './bridge-runtime.ts'
import type { Page } from 'playwright-core'

const upstreamRoot = new URL('../../../vendor/', import.meta.url)
const load = (project: string, file: string): Promise<any> => import(new URL(`${project}/${file}`, upstreamRoot).href)
const writes = new Set(['like', 'favorite', 'comment', 'commentReply', 'commentDelete', 'dmSend', 'notifyReply', 'smsCode'])

export interface FullUpstreamRuntime {
  bridge: FullBridge
  original: any
  methods: readonly string[]
  invoke(method: string, args?: JsonObject): Promise<any>
  page(role: PageRole): Promise<Page>
  libraries: {
    browser(): Promise<any>
    comments(): Promise<any>
    media(): Promise<any>
    bot(): Promise<any>
  }
  close(): Promise<void>
}

/** Complete original runtime, queues, watcher implementations and service methods.
 * Only transport and deployment-specific paths are supplied by dybot.
 */
export async function createFullUpstreamRuntime(options: {
  role: 'owner' | 'avatar'; endpoint: string; directory: string; ownerName?: string; config?: JsonObject; bridge?: FullBridge
}): Promise<FullUpstreamRuntime> {
  const fullBridge = options.bridge ?? await createFullBridge(options)
  try {
    const [{ createRuntime }, { LocalSocketTransport }] = await Promise.all([
      load('dsh-douyin', 'lib/index.js'), load('dsh-douyin', 'lib/transport.js'),
    ])
    const transport: any = new LocalSocketTransport({
      shotsDir: join(options.directory, 'shots'), maxScreenshotBytes: 8 * 1024 * 1024,
    })
    transport.preflight = () => {}
    transport.request = (payload: JsonObject) => fullBridge.request(payload)
    transport.readFile = async (file: string) => {
      // Keep upstream's path and byte validation, but use local managed storage.
      const { assertSafeShotPath } = await load('dsh-douyin', 'lib/transport.js')
      const safe = assertSafeShotPath(file, join(options.directory, 'shots'))
      const data = readFileSync(safe)
      if (data.length > 8 * 1024 * 1024) throw Error('Screenshot exceeds configured limit')
      return data
    }
    const useRole = (args?: JsonObject): PageRole => args?.role ?? 'main'
    transport.focusPage = async (args?: JsonObject) => {
      const page = await fullBridge.page(useRole(args)); await page.bringToFront(); return true
    }
    transport.pasteText = async (text: string, args?: JsonObject) => {
      const page = await fullBridge.page(useRole(args)); await page.keyboard.insertText(text); return true
    }
    transport.press = async (key: string, args?: JsonObject) => {
      const page = await fullBridge.page(useRole(args)); await page.keyboard.press(key); return true
    }
    transport.clearText = async (args?: JsonObject) => {
      const page = await fullBridge.page(useRole(args)); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.press('Backspace'); return true
    }
    transport.clickAt = async (args: JsonObject) => {
      const page = await fullBridge.page(useRole(args)); await page.mouse.click(args.x, args.y); return true
    }
    const rawConfig = {
      transport: 'local-socket', localSocket: join(options.directory, 'bridge.sock'),
      auditFile: join(options.directory, 'upstream-audit.jsonl'), shotsDir: join(options.directory, 'shots'),
      screenshotDir: join(options.directory, 'screenshots'), downloadDir: join(options.directory, 'downloads'),
      dmOwnerFile: join(options.directory, 'dm-owner.txt'), dmAllowlistFile: join(options.directory, 'dm-allowlist.json'),
      dmWatchStateFile: join(options.directory, 'dm-watch-state.json'), notifyWatchStateFile: join(options.directory, 'notify-watch-state.json'),
      notifyWatchLogFile: join(options.directory, 'notify-watch.log'),
      dmInputSelector: '[data-slate-editor="true"],[contenteditable="true"][data-placeholder="发送消息"]',
      dmOwnerAliases: options.ownerName ? [options.ownerName] : [], dmOwnerDisplayName: options.ownerName || '',
      homeCwd: options.directory, channelCwds: [options.directory], ownerPrivateDirs: [options.directory],
      // 默认落点改用无自动播视频流的个人主页，降低无头浏览器 CPU/内存开销；仍支持通过 DYBO_UPSTREAM_CONFIG 覆写。
      homeUrl: 'https://www.douyin.com/user/self',
      notifyWatchEnabled: false, dmWatchEnabled: false, riskNotifyEnabled: false, dmKeepPanelOpen: true,
      // dybot 策略层统一管控限流、时段与发送门禁；此处放开上游内置默认限制，仍可通过 DYBO_UPSTREAM_CONFIG 覆写。
      minIntervalMs: 0,
      dmDailyLimit: 0,
      dmReplyWindowMs: 0,
      dmSendWaitMs: 3000,
      timeWindows: { weekday: ['00:00-24:00'], weekend: ['00:00-24:00'], silence: [] },
      ...options.config,
    }
    for (const folder of ['screenshots', 'downloads']) mkdirSync(join(options.directory, folder), { recursive: true })
    const original = createRuntime({ rawConfig, transport, logger: { info() {}, warn() {}, error() {} } })
    const methods = Object.freeze(Object.keys(original.rawService).filter(key => typeof original.rawService[key] === 'function').sort())
    if (original.cfg.enabled !== false && original.cfg.notifyWatchEnabled === true) original.notifyWatcher.start()
    if (original.cfg.enabled !== false && original.cfg.dmWatchEnabled === true) original.dmWatcher.start()
    let closed = false
    let closePromise: Promise<void> | undefined
    return {
      bridge: fullBridge, original, methods,
      async invoke(method, args = {}) {
        if (closed) throw Error('Upstream runtime disposed')
        if (!methods.includes(method)) throw Error(`Unknown upstream method: ${method}`)
        if (options.role === 'owner' && writes.has(method)) throw Object.assign(Error('Owner channel is read-only'), { code: 'E_OWNER_READONLY' })
        const fn = original.service[method] ?? original.rawService[method]
        return await fn(args)
      },
      page: role => fullBridge.page(role),
      libraries: {
        browser: () => load('dsh-douyin-agent', 'chat-browser.mjs'),
        comments: () => load('dsh-douyin-agent', 'comment-browser.mjs'),
        media: () => load('dsh-douyin-agent', 'media/index.mjs'),
        bot: () => load('dsh-bot-v2', 'dsh-aurabot/src/douyin/site.js'),
      },
      close() { return closePromise ??= (async () => {
        closed = true
        original.notifyWatcher.stop()
        original.dmWatcher.stop()
        await Promise.allSettled([original.userQueue.tail, original.watchQueue.tail])
        await fullBridge.close()
      })() },
    }
  } catch (error) { await fullBridge.close(); throw error }
}
