import { join } from 'node:path'
import type { Page } from 'playwright-core'
import { createBrowserChannel, type BrowserChannelOptions, type PageOps } from '../browser-adapter.ts'
import { OwnerReadOnlyError, NotSupportedError, type ChatMessage, type ConversationRow, type DouyinChannel } from '../contract.ts'
import type { Outbound, SendReceipt } from '../../types.ts'
import { SCRIPTS } from '../dom/scripts.ts'
import { createFullUpstreamRuntime, type FullUpstreamRuntime } from './runtime.ts'
import type { JsonObject, PageRole } from './bridge-runtime.ts'
import { readConversationSnapshot } from '../cdp/chat-store-observer.ts'
import type { NetworkResponseTap } from '../cdp/network-tap.ts'

export function playwrightPageOps(pageOrGetter: Page | (() => Promise<Page>)): PageOps {
  const resolvePage = async (): Promise<Page> =>
    typeof pageOrGetter === 'function' ? await pageOrGetter() : pageOrGetter
  return {
    async eval(expression) {
      const page = await resolvePage()
      const result = await page.evaluate(expression)
      if (typeof result === 'string') { try { return JSON.parse(result) } catch { return result } }
      return result
    },
    async navigate(url) {
      const page = await resolvePage()
      if (page.url() !== url) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    },
    currentUrl: async () => (await resolvePage()).url(),
    async type(text) {
      const page = await resolvePage()
      const chars = Array.from(text)
      if (chars.length <= 80) {
        for (const ch of chars) {
          await page.keyboard.insertText(ch)
          await new Promise(resolve => setTimeout(resolve, 65))
        }
      } else {
        await page.keyboard.insertText(text)
      }
      await new Promise(resolve => setTimeout(resolve, 120))
    },
    async click(x, y) {
      const page = await resolvePage()
      if (typeof page.mouse.move === 'function') await page.mouse.move(x, y, { steps: 6 })
      await page.mouse.click(x, y)
      await new Promise(resolve => setTimeout(resolve, 120))
    },
    async pressEnter() { await (await resolvePage()).keyboard.press('Enter') },
  }
}

const nativeReferences = String.raw`(() => {
  const items = [...document.querySelectorAll('[data-e2e="conversation-item"]')].map(row => {
    let fiber = row[Object.keys(row).find(key => key.startsWith('__reactFiber$'))];
    let conversation;
    for (let depth = 0; fiber && depth < 8; depth++, fiber = fiber.return) {
      if (fiber.memoizedProps?.conversation?.id) { conversation = fiber.memoizedProps.conversation; break; }
    }
    const titleNode = row.querySelector('.conversationConversationItemtitle');
    const rawName = (titleNode ? titleNode.innerText : '') || (row.innerText || '').split('\n').map(x => x.trim()).find(Boolean) || '';
    return {
      nativeId: row.getAttribute('data-conversation-id') || row.getAttribute('data-id') || conversation?.id || '',
      name: rawName.replace(/\s+/g, ' ').trim(),
      isGroup: conversation?.type === 2,
      lastMessageId: String(conversation?.lastMessage?.serverId || conversation?.lastMessage?.id || ''),
      lastSenderId: String(conversation?.lastMessage?.sender || ''),
    };
  });
  return JSON.stringify({ ok: true, items });
})()`

const normalizeName = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim()
const IDLE_NOTIFY_URL = 'https://www.douyin.com/user/self'
const HEAVY_OR_MODAL_URL_RE = /(?:[?&]modal_id=|[?&]recommend=1|\/video\/|\/note\/|\/root\/live\/|^https:\/\/(?:www\.)?douyin\.com\/?$)/
const LIST_CACHE_TTL_MS = 5_000

/**
 * 抖音顶栏「通知」弹窗靠 React onMouseEnter 展开；无头 Xvfb 下单纯 click 往往无法触发 hover。
 * 在调用上游 notifyList 前先主动触发一次 React hover，让 [data-e2e="listDlgTest-container"] 挂载，
 * 随后上游 notifyList 检测到面板已开会直接复用并解析条目，无需修改任何上游代码。
 */
const openNotifyPopoverScript = String.raw`(() => {
  for (const v of document.querySelectorAll('video')) {
    try { if (!v.paused) v.pause(); } catch {}
  }
  if (document.querySelector('[data-e2e="listDlgTest-container"]')) {
    return JSON.stringify({ ok: true, alreadyOpen: true, open: true });
  }
  const buttons = [...document.querySelectorAll('header [data-e2e="something-button"]')];
  const btn = buttons.find(el => /^(通知|互动消息)$/.test((el.innerText || '').trim())) ?? buttons[2];
  if (!btn) return JSON.stringify({ ok: false, reason: 'notify_button_missing', open: false });
  let triggered = 0;
  let cur = btn;
  for (let i = 0; i < 6 && cur; i++, cur = cur.parentElement) {
    const propKey = Object.keys(cur).find(k => k.startsWith('__reactProps$'));
    const props = propKey ? cur[propKey] : null;
    if (!props) continue;
    for (const h of ['onMouseEnter', 'onMouseOver']) {
      if (typeof props[h] === 'function') {
        try {
          props[h]({ type: h.slice(2).toLowerCase(), target: cur, currentTarget: cur, stopPropagation() {}, preventDefault() {} });
          triggered += 1;
        } catch {}
      }
    }
  }
  const open = Boolean(document.querySelector('[data-e2e="listDlgTest-container"]'));
  return JSON.stringify({ ok: triggered > 0 || open, triggered, open });
})()`

const checkNotifyPanelOpenScript = String.raw`(() => JSON.stringify({ open: Boolean(document.querySelector('[data-e2e="listDlgTest-container"]')) }))()`

const openByStoreScript = (id: string) => `(() => {
  try {
    const cs = window.conversationStore;
    if (!cs || typeof cs.setCurConversation !== 'function') return JSON.stringify({ ok: false, reason: 'store_unavailable' });
    const hasConv =
      (cs.conversationMap && typeof cs.conversationMap.has === 'function' && cs.conversationMap.has(${JSON.stringify(id)})) ||
      (cs.strangerConversationMap && typeof cs.strangerConversationMap.has === 'function' && cs.strangerConversationMap.has(${JSON.stringify(id)}));
    if (!hasConv) return JSON.stringify({ ok: false, reason: 'conversation_not_in_store' });
    cs.setCurConversation(${JSON.stringify(id)});
    return JSON.stringify({ ok: true, via: 'conversationStore' });
  } catch (e) {
    return JSON.stringify({ ok: false, reason: String(e && e.message || e) });
  }
})()`

const PRE_SEND_FAILED_CODES = new Set([
  'E_BAD_ARG',
  'E_CONFIRM_REQUIRED',
  'E_NOT_FOUND',
  'E_AMBIGUOUS',
  'E_STALE',
  'E_QUOTA',
  'E_DISABLED',
  'E_INPUT_NOT_EMPTY',
])

export interface UpstreamApi {
  methods: readonly string[]
  commands: readonly string[]
  invoke(method: string, args?: JsonObject): Promise<unknown>
}
export type FullChannel = ReturnType<typeof createBrowserChannel> & { upstream: UpstreamApi; backend: 'upstream' }

export async function createUpstreamChannel(options: Omit<BrowserChannelOptions, 'page'> & {
  endpoint: string
  directory: string
  ownerName?: string
  upstreamConfig?: JsonObject
  upstream?: FullUpstreamRuntime
  networkTap?: NetworkResponseTap
  useMemoryStore?: boolean
}): Promise<{ channel: FullChannel; upstream: FullUpstreamRuntime; close(): Promise<void> }> {
  const upstream = options.upstream ?? await createFullUpstreamRuntime({ ...options, config: options.upstreamConfig })
  try {
    const pages = new Map<PageRole, PageOps>()
    for (const role of ['main', 'notify', 'dm'] as PageRole[]) {
      // 首次预热确认角色页存在，后续每次操作动态重取存活页（防 /note/ 重定向关旧页导致 Target closed）
      await upstream.page(role)
      pages.set(role, playwrightPageOps(() => upstream.page(role)))
    }
    const main = createBrowserChannel({ ...options, page: pages.get('main')! })
    const dm = createBrowserChannel({ ...options, page: pages.get('dm')! })
    const references = new Map<string, { opaqueId: string; nativeId: string; name: string; isGroup: boolean; lastMessageId?: string; lastSenderId?: string }>()
    const check = (result: JsonObject, name: string) => {
      if (result?.ok !== true) throw new NotSupportedError(`${name}: ${result?.code ?? result?.error ?? 'upstream_failed'}`)
      return result
    }
    const ensureDmTop = async () => {
      const dmPage = pages.get('dm')!
      const url = await dmPage.currentUrl().catch(() => '')
      if (!/\/chat(?:[/?#]|$)/.test(url)) await dmPage.navigate('https://www.douyin.com/chat')
      const scrolled = await dmPage.eval(SCRIPTS.scrollChatListTopScript()).catch(() => ({ scrolled: false })) as JsonObject
      if (scrolled?.scrolled === true) await new Promise(resolve => setTimeout(resolve, 200))
      for (let attempt = 0; attempt < 25; attempt++) {
        const ready = await dmPage.eval(SCRIPTS.readChatRowsScript(1)).catch(() => ({ ok: false, reason: 'conversations_loading' })) as JsonObject
        if (ready?.ok === true) break
        if (ready?.reason !== 'conversations_loading') break
        await new Promise(resolve => setTimeout(resolve, 200))
      }
    }
    const verifyOpenConversation = async (id: string) => {
      await dm.openConversation(id)
      let current = await pages.get('dm')!.eval(SCRIPTS.readCurrentChatScript()) as JsonObject
      for (let attempt = 0; (current.conversationId !== id || current.renderedConversationId !== id) && attempt < 25; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 200))
        current = await pages.get('dm')!.eval(SCRIPTS.readCurrentChatScript()) as JsonObject
      }
      if (current.conversationId !== id || current.renderedConversationId !== id) throw new NotSupportedError('完整上游打开后的真实会话身份不匹配')
    }
    const useMemoryStore = options.useMemoryStore !== false
    const now = options.now ?? (() => Date.now())
    let lastListCache: { at: number; limit: number } | undefined
    const toConversationRow = (row: { nativeId: string; name: string; isGroup: boolean; lastMessageId?: string; lastSenderId?: string }): ConversationRow => ({
      conversationId: row.nativeId,
      name: row.name,
      isGroup: row.isGroup,
      ...(row.lastMessageId ? { lastMessageId: row.lastMessageId } : {}),
      ...(row.lastSenderId ? { lastSenderId: row.lastSenderId } : {}),
    })
    const list = async (limit = 30, force = false): Promise<ConversationRow[]> => {
      if (!force && lastListCache && now() - lastListCache.at < LIST_CACHE_TTL_MS && lastListCache.limit >= limit && references.size > 0) {
        return [...references.values()].slice(0, limit).map(toConversationRow)
      }
      // 优先纯内存读取 window.conversationStore（<5ms，零 DOM 滚动与点击）；不可用时回退上游 dmList
      if (useMemoryStore && !force) {
        const rawDmPage = await upstream.page('dm').catch(() => undefined)
        const snap = rawDmPage ? await readConversationSnapshot(rawDmPage, limit) : null
        if (snap && snap.length > 0) {
          return snap
        }
      }
      await ensureDmTop()
      const result = check(await upstream.invoke('dmList', { limit }), 'upstream.dmList')
      const native = await pages.get('dm')!.eval(nativeReferences) as JsonObject
      references.clear()
      const resultRows = (result.items ?? result.conversations ?? []).map((row: JsonObject) => ({
        ...row,
        normalizedName: normalizeName(row.name),
      }))
      const nativeItems = (native.items ?? []).map((item: JsonObject) => ({
        ...item,
        normalizedName: normalizeName(item.name),
      }))
      for (const row of resultRows) {
        if (!row.normalizedName) continue
        const matches = nativeItems.filter((item: JsonObject) => item.normalizedName === row.normalizedName && item.nativeId)
        // Matching parallel views is only for preserving native IDs. Ambiguous names never become identities.
        if (matches.length !== 1 || resultRows.filter((item: JsonObject) => item.normalizedName === row.normalizedName).length !== 1) continue
        const item = matches[0]
        references.set(item.nativeId, {
          opaqueId: row.id ?? row.conversationId,
          nativeId: item.nativeId,
          name: row.normalizedName,
          isGroup: item.isGroup,
          lastMessageId: item.lastMessageId ? String(item.lastMessageId) : undefined,
          lastSenderId: item.lastSenderId ? String(item.lastSenderId) : undefined,
        })
      }
      lastListCache = { at: now(), limit }
      return [...references.values()].slice(0, limit).map(toConversationRow)
    }
    const reference = async (id: string, force = false) => {
      if (!force && lastListCache && now() - lastListCache.at < LIST_CACHE_TTL_MS) {
        const cached = references.get(id)
        if (cached) return cached
      }
      await list(100, true)
      const result = references.get(id)
      if (!result) throw new NotSupportedError('指定稳定会话 ID 未在完整上游列表中唯一匹配')
      return result
    }
    const ensureNotifyPopoverOpen = async (forceReload = false): Promise<void> => {
      const notifyPage = pages.get('notify')!
      const url = await notifyPage.currentUrl().catch(() => '')
      const needNavigate = forceReload || !/^https:\/\/(?:www\.)?douyin\.com\//.test(url) || HEAVY_OR_MODAL_URL_RE.test(url)
      if (needNavigate) {
        if (forceReload) {
          const rawNotify = await upstream.page('notify')
          await rawNotify.goto(IDLE_NOTIFY_URL, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {})
        } else {
          await notifyPage.navigate(IDLE_NOTIFY_URL).catch(() => {})
        }
        await new Promise(resolve => setTimeout(resolve, 1500))
      }
      const trigger = await notifyPage.eval(openNotifyPopoverScript).catch(() => ({ ok: false })) as JsonObject
      if (trigger?.open === true || trigger?.ok !== true) return
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 250))
        const state = await notifyPage.eval(checkNotifyPanelOpenScript).catch(() => ({ open: false })) as JsonObject
        if (state?.open === true) return
      }
    }
    const facade = Object.assign(Object.create(null), main, {
      role: options.role,
      readOnly: options.role === 'owner',
      backend: 'upstream' as const,
      async status() { const value = await dm.status(); return { ...value, note: `完整上游 dsh-douyin；${upstream.methods.length} 个服务方法，main/notify/dm 独立页` } },
      async listConversations({ limit = 30 } = {}) { return list(limit) },
      async openConversation(id: string) {
        if (useMemoryStore) {
          const dmPage = pages.get('dm')!
          const url = await dmPage.currentUrl().catch(() => '')
          if (!/\/chat(?:[/?#]|$)/.test(url)) await dmPage.navigate('https://www.douyin.com/chat')
          const switched = await dmPage.eval(openByStoreScript(id)).catch(() => ({ ok: false })) as JsonObject
          if (switched?.ok === true && switched?.via === 'conversationStore') {
            let current = await dmPage.eval(SCRIPTS.readCurrentChatScript()).catch(() => ({})) as JsonObject
            for (let attempt = 0; (current.conversationId !== id || current.renderedConversationId !== id) && attempt < 25; attempt++) {
              await new Promise(resolve => setTimeout(resolve, 150))
              current = await dmPage.eval(SCRIPTS.readCurrentChatScript()).catch(() => ({})) as JsonObject
            }
            if (current.conversationId === id && current.renderedConversationId === id) return
          }
        }
        await reference(id)
        await ensureDmTop()
        await verifyOpenConversation(id)
      },
      async readMessages({ conversationId, limit = 30 }: { conversationId: string; limit?: number }): Promise<ChatMessage[]> {
        if (useMemoryStore) {
          const dmPage = pages.get('dm')!
          const url = await dmPage.currentUrl().catch(() => '')
          if (!/\/chat(?:[/?#]|$)/.test(url)) await dmPage.navigate('https://www.douyin.com/chat')
          const switched = await dmPage.eval(openByStoreScript(conversationId)).catch(() => ({ ok: false })) as JsonObject
          if (switched?.ok === true && switched?.via === 'conversationStore') {
            let current = await dmPage.eval(SCRIPTS.readCurrentChatScript()).catch(() => ({})) as JsonObject
            for (let attempt = 0; (current.conversationId !== conversationId || current.renderedConversationId !== conversationId) && attempt < 25; attempt++) {
              await new Promise(resolve => setTimeout(resolve, 150))
              current = await dmPage.eval(SCRIPTS.readCurrentChatScript()).catch(() => ({})) as JsonObject
            }
            if (current.conversationId === conversationId && current.renderedConversationId === conversationId) {
              return dm.readMessages({ conversationId, limit })
            }
          }
        }
        const ref = await reference(conversationId)
        await ensureDmTop()
        // 完整经过原上游 dmRead；归顶后左侧列表已稳定在顶部活跃窗口。
        check(await upstream.invoke('dmRead', { conversationId: ref.opaqueId, limit }), 'upstream.dmRead')
        // 确认并锁定平台原生会话 ID，再读取带平台 seq/sender/createdAt 的消息列表。
        await ensureDmTop()
        await verifyOpenConversation(conversationId)
        return dm.readMessages({ conversationId, limit })
      },
      async listNotifications({ limit = 20 } = {}) {
        const beforeAt = now()
        await ensureNotifyPopoverOpen(false)
        // 若 CDP Network 旁路已捕获到带精确 workId/commentId 的真实 /aweme/v1/web/notice/ JSON，优先返回
        const tapped = options.networkTap?.getNotifications(limit, 30_000)
        if (tapped && tapped.capturedAt >= beforeAt - 5_000 && tapped.items.some((r) => r.hasLocator)) {
          await upstream.invoke('notifyClose').catch(() => {})
          return tapped.items
        }
        let raw = await upstream.invoke('notifyList', { limit })
        if (raw?.ok !== true && raw?.code === 'E_SELECTOR_MISS') {
          await ensureNotifyPopoverOpen(true)
          raw = await upstream.invoke('notifyList', { limit })
        }
        const afterTap = options.networkTap?.getNotifications(limit, 30_000)
        if (afterTap && afterTap.capturedAt >= beforeAt - 5_000 && afterTap.items.some((r) => r.hasLocator)) {
          return afterTap.items
        }
        const result = check(raw, 'upstream.notifyList')
        return (result.items ?? []).map((row: JsonObject) => ({
          kind: row.type === 'comment_reply' ? 'comment_reply' : row.type === 'mention' ? 'mention' : row.type === 'follow' ? 'follow' : 'like',
          actorId: row.actorId || undefined, actorName: row.actor || row.actorName || undefined,
          workId: row.workId || row.videoId || undefined, commentId: row.commentId || undefined,
          text: row.text, hasLocator: Boolean((row.workId || row.videoId) && row.commentId),
        }))
      },
      async getWork(input: { workId: string }) {
        check(await upstream.invoke('open', { videoId: input.workId }), 'upstream.open')
        return main.getWork(input)
      },
      async listUserWorks(input?: { uid?: string; secUid?: string; limit?: number }) {
        return main.listUserWorks ? main.listUserWorks(input) : []
      },
      async fetchMedia(input: { workId: string }) {
        check(await upstream.invoke('open', { videoId: input.workId }), 'upstream.open')
        return main.fetchMedia(input)
      },
      async extractFrames(input: Parameters<DouyinChannel['extractFrames']>[0]) {
        check(await upstream.invoke('open', { videoId: input.workId }), 'upstream.open')
        return main.extractFrames(input)
      },
      async listComments(input: { workId: string; limit?: number }) {
        const beforeAt = now()
        const limit = input.limit ?? 20
        try {
          await upstream.invoke('comments', { videoId: input.workId, limit })
        } catch {
          // /note/ 图文重定向或旧选择器失败时，由原生路径导航并读取
          await pages.get('main')!.navigate(`https://www.douyin.com/video/${input.workId}`).catch(() => {})
          await new Promise(resolve => setTimeout(resolve, 1500))
        }
        // 优先读取 CDP Network 旁路刚捕获的完整 /aweme/v1/web/comment/list/ JSON（含精确 text_extra @ 与子评）
        const tapped = options.networkTap?.getComments(input.workId, 30_000)
        if (tapped && tapped.capturedAt >= beforeAt - 10_000 && tapped.items.length > 0) {
          return { workId: input.workId, items: tapped.items.slice(0, limit), hasMore: tapped.hasMore }
        }
        return main.listComments(input)
      },
      async readThread(input: { workId: string; commentId: string }) {
        const tappedThread = options.networkTap?.getThread(input.workId, input.commentId)
        if (tappedThread && tappedThread.items.length > 0) return tappedThread.items
        const tappedList = options.networkTap?.getComments(input.workId)
        const matched = tappedList?.items.find((c) => c.commentId === input.commentId)
        if (matched?.replies?.length && (!matched.replyCount || matched.replies.length >= matched.replyCount)) {
          return matched.replies
        }
        try {
          await upstream.invoke('comments', { videoId: input.workId, limit: 50 })
        } catch {
          // 降级到原生页面读取
        }
        const afterThread = options.networkTap?.getThread(input.workId, input.commentId)
        if (afterThread && afterThread.items.length > 0) return afterThread.items
        return main.readThread(input)
      },
      async send(out: Outbound, operationId: string): Promise<SendReceipt> {
        if (options.role === 'owner') throw new OwnerReadOnlyError()
        if (out.target.kind === 'comment') {
          // 严格按精确 commentId（React Fiber commentInfo.cid）定向回复并回读新服务端 cid，绝不回错楼层
          return main.send(out, operationId)
        }
        const id = out.target.kind === 'dm' ? out.target.conversationId : out.target.groupId
        // 方案 A：若内存 conversationStore 可用，直接精准切会话 + 真人键鼠发送与服务端 ID 回读，跳过耗时的全量 dmList(100)
        if (useMemoryStore) {
          const dmPage = pages.get('dm')!
          const url = await dmPage.currentUrl().catch(() => '')
          if (!/\/chat(?:[/?#]|$)/.test(url)) await dmPage.navigate('https://www.douyin.com/chat')
          const switched = await dmPage.eval(openByStoreScript(id)).catch(() => ({ ok: false })) as JsonObject
          if (switched?.ok === true && switched?.via === 'conversationStore') {
            let current = await dmPage.eval(SCRIPTS.readCurrentChatScript()).catch(() => ({})) as JsonObject
            for (let attempt = 0; (current.conversationId !== id || current.renderedConversationId !== id) && attempt < 25; attempt++) {
              await new Promise(resolve => setTimeout(resolve, 150))
              current = await dmPage.eval(SCRIPTS.readCurrentChatScript()).catch(() => ({})) as JsonObject
            }
            if (current.conversationId === id && current.renderedConversationId === id) {
              const focus = await dmPage.eval(SCRIPTS.focusInputScript('chat')) as JsonObject
              if (focus.ok !== true) return { status: 'failed', code: `E_${String(focus.reason).toUpperCase()}`, at: now() }
              const before = await dmPage.eval(SCRIPTS.prepareChatSendScript()) as JsonObject
              if (before.ok !== true || before.conversationId !== id || !before.uid) {
                return { status: 'failed', code: 'E_CHAT_NOT_READY', at: now() }
              }
              // 真人聚焦：把 /chat 提到前台并用真实鼠标点击 SlateJS 输入框，避免 JS focus 丢键盘焦点
              const rawDm = await upstream.page('dm').catch(() => undefined)
              if (rawDm && typeof rawDm.bringToFront === 'function') await rawDm.bringToFront().catch(() => {})
              const editorPt = await dmPage.eval(`(() => {
                const box = document.querySelector('[data-slate-editor="true"],[contenteditable="true"]');
                if (!box || typeof box.getBoundingClientRect !== 'function') return JSON.stringify({ ok: false });
                const r = box.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return JSON.stringify({ ok: false });
                return JSON.stringify({ ok: true, x: Math.round(r.left + Math.min(40, r.width / 2)), y: Math.round(r.top + Math.min(20, r.height / 2)) });
              })()`).catch(() => ({ ok: false })) as JsonObject
              if (editorPt?.ok === true && typeof editorPt.x === 'number' && typeof editorPt.y === 'number') {
                await dmPage.click?.(editorPt.x, editorPt.y)
              }
              // SlateJS 对多行 \n 容易插入换行而非发送，规范成单行空格避免卡草稿
              const textToSend = out.content.replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ').trim()
              await dmPage.type(textToSend)
              const still = await dmPage.eval(SCRIPTS.readCurrentChatScript()) as JsonObject
              if (still.conversationId !== id || still.renderedConversationId !== id) {
                return { status: 'failed', code: 'E_TARGET_CHANGED', at: now() }
              }
              // 优先点击抖音真实的 .e2e-send-msg-btn 按钮，没有再按 Enter，最后检查是否残留未清草稿补点一次
              const sendBtnPt = await dmPage.eval(`(() => {
                const btn = document.querySelector('.e2e-send-msg-btn, [data-e2e="chat-send-btn"]');
                if (!btn || typeof btn.getBoundingClientRect !== 'function') return JSON.stringify({ ok: false });
                const r = btn.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return JSON.stringify({ ok: false });
                return JSON.stringify({ ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
              })()`).catch(() => ({ ok: false })) as JsonObject
              if (sendBtnPt?.ok === true && typeof sendBtnPt.x === 'number' && typeof sendBtnPt.y === 'number') {
                await dmPage.click?.(sendBtnPt.x, sendBtnPt.y)
              } else {
                const submit = await dmPage.eval(SCRIPTS.submitChatScript()) as JsonObject
                if (submit.ok !== true) {
                  if (submit.reason !== 'submit_not_found') return { status: 'failed', code: 'E_SUBMIT_FAILED', at: now() }
                  await dmPage.pressEnter?.()
                }
              }
              await new Promise(resolve => setTimeout(resolve, 250))
              await dmPage.eval(`(() => {
                const box = document.querySelector('[data-slate-editor="true"],[contenteditable="true"]');
                const remain = ((box && (box.value || box.innerText)) || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim();
                if (!remain) return JSON.stringify({ cleared: true });
                const btn = document.querySelector('.e2e-send-msg-btn');
                if (btn && typeof btn.click === 'function') btn.click();
                return JSON.stringify({ cleared: false, retriedBtn: Boolean(btn) });
              })()`).catch(() => {})
              lastListCache = undefined
              for (let attempt = 0; attempt < 25; attempt++) {
                const proof = await dmPage.eval(SCRIPTS.verifyChatSendScript(textToSend, before.ids, String(before.uid), id)) as JsonObject
                if (proof.verified === true) return { status: 'confirmed', messageId: String(proof.messageId), at: now() }
                await new Promise(resolve => setTimeout(resolve, 200))
              }
              return { status: 'uncertain', code: 'E_VERIFY_FAILED', at: now() }
            }
          }
        }
        const ref = await reference(id, true)
        lastListCache = undefined
        await ensureDmTop()
        await verifyOpenConversation(id)
        const focus = await pages.get('dm')!.eval(SCRIPTS.focusInputScript('chat')) as JsonObject
        if (focus.ok !== true) return { status: 'failed', code: `E_${String(focus.reason).toUpperCase()}`, at: Date.now() }
        const before = await pages.get('dm')!.eval(SCRIPTS.prepareChatSendScript()) as JsonObject
        if (before.ok !== true || before.conversationId !== id) return { status: 'failed', code: 'E_CHAT_NOT_READY', at: Date.now() }
        // 再次归顶确保上游 dmSend 内部 listDmConversations 稳定命中目标会话
        await ensureDmTop()
        const result = await upstream.invoke('dmSend', { conversationId: ref.opaqueId, text: out.content, confirm: true })
        const preSendFailed = result?.ok !== true && PRE_SEND_FAILED_CODES.has(String(result?.code ?? ''))
        if (preSendFailed) {
          return { status: 'failed', code: String(result.code || 'E_UPSTREAM_SEND'), at: Date.now() }
        }
        // 即使上游内部旧回读返回 E_UNVERIFIED，只要已进入提交阶段，都以平台原生服务端 ID 为最终确认依据。
        for (let attempt = 0; attempt < 20; attempt++) {
          const proof = await pages.get('dm')!.eval(SCRIPTS.verifyChatSendScript(out.content, before.ids, String(before.uid), id)) as JsonObject
          if (proof.verified === true) return { status: 'confirmed', messageId: String(proof.messageId), at: Date.now() }
          await new Promise(resolve => setTimeout(resolve, 200))
        }
        return {
          status: 'uncertain',
          code: result?.ok === true ? 'E_UPSTREAM_RECEIPT_UNCONFIRMED' : String(result?.code || 'E_UPSTREAM_SEND'),
          at: Date.now(),
        }
      },
    }) as FullChannel
    let tail: Promise<unknown> = Promise.resolve()
    const serial = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = tail.then(operation)
      tail = result.catch(() => undefined)
      return result
    }
    const dmListMethods = new Set(['dmList', 'dmRead', 'dmSend', 'dmPollConversations', 'dmProbeDirection'])
    facade.upstream = {
      methods: upstream.methods,
      commands: upstream.bridge.commands,
      invoke: (method, args) => serial(async () => {
        if (dmListMethods.has(method)) await ensureDmTop()
        if (method === 'notifyList') await ensureNotifyPopoverOpen(false)
        return upstream.invoke(method, args)
      }),
    }
    const channel = new Proxy(facade, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (typeof value !== 'function' || key === 'subscribe' || key === 'push') return value
        return (...args: unknown[]) => serial(() => value.apply(target, args))
      },
    })
    return { channel, upstream, async close() { await tail; await upstream.close() } }
  } catch (error) { await upstream.close(); throw error }
}
