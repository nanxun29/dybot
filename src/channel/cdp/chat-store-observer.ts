import type { Page } from 'playwright-core'
import type { ChannelEvent, InboundAttachment } from '../../types.ts'
import type { ConversationRow } from '../contract.ts'
import { classifyMention } from '../../runtime/mention.ts'

export interface RawStoreMessage {
  conversationId: string
  isGroup: boolean
  conversationName?: string
  seq: string
  senderId: string
  senderName?: string
  msgType: number
  createdAt?: number | string
  content?: string
  ext?: Record<string, unknown>
  mentionedUsers?: unknown
}

export interface ParsedStoreMessage {
  conversationId: string
  isGroup: boolean
  conversationName?: string
  seq: string
  senderId: string
  senderName?: string
  text: string
  mentionedUserIds: string[]
  mediaKind?: 'image' | 'video-card' | 'voice' | 'emoji'
  attachments?: InboundAttachment[]
  workId?: string
  at: number
}

const SYSTEM_MSG_TYPES = new Set([1, 1001, 1002, 1003, 1004, 1005, 1006, 1007])

function parseUidList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v ?? '').trim()).filter(Boolean)
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.map((v) => String(v ?? '').trim()).filter(Boolean)
      } catch {
        // fall through to comma split
      }
    }
    return trimmed.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
  }
  return []
}

/**
 * 纯函数解析抖音 Web `window.conversationStore` 的 `lastMessage`。
 * 过滤火花/系统提示（type=1），准确提取文本、@ UID、分享视频卡 workId 与媒体类型。
 */
export function parseChatStoreMessage(raw: RawStoreMessage, now = Date.now): ParsedStoreMessage | null {
  const conversationId = String(raw.conversationId ?? '').trim()
  const seq = String(raw.seq ?? '').trim()
  const senderId = String(raw.senderId ?? '').trim()
  if (!conversationId || !seq) return null
  if (SYSTEM_MSG_TYPES.has(Number(raw.msgType))) return null

  let parsed: Record<string, unknown> | undefined
  if (typeof raw.content === 'string' && raw.content.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(raw.content)
      if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>
    } catch {
      parsed = undefined
    }
  }

  // 系统提示类 aweType（如火花提示 239）且无正文直接跳过
  if (parsed && typeof parsed.tips === 'string' && !parsed.text && !parsed.aweme_info) {
    return null
  }

  let text = ''
  if (parsed && typeof parsed.text === 'string') {
    text = parsed.text.trim()
  } else if (!parsed && typeof raw.content === 'string') {
    text = raw.content.trim()
  }

  const mentionSet = new Set<string>()
  for (const id of parseUidList(raw.mentionedUsers)) mentionSet.add(id)
  if (raw.ext && typeof raw.ext === 'object') {
    for (const key of ['s:mentioned_users', 'a:mentioned_uids', 'mentioned_users', 'mentioned_uids']) {
      for (const id of parseUidList(raw.ext[key])) mentionSet.add(id)
    }
  }
  if (parsed) {
    for (const id of parseUidList(parsed.mention_users ?? parsed.mentioned_users)) mentionSet.add(id)
    if (Array.isArray(parsed.richTextInfos)) {
      for (const item of parsed.richTextInfos) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const uid = String(rec.uid ?? rec.user_id ?? rec.userId ?? '').trim()
        if (uid) mentionSet.add(uid)
      }
    }
  }

  const pickUrl = (v: unknown): string | undefined => {
    if (typeof v === 'string' && /^https?:\/\//.test(v)) return v
    if (v && typeof v === 'object') {
      const rec = v as Record<string, unknown>
      for (const k of ['origin_url_list', 'large_url_list', 'url_list', 'medium_url_list', 'thumb_url_list']) {
        const arr = rec[k]
        if (Array.isArray(arr)) {
          const hit = arr.find((x) => typeof x === 'string' && /^https?:\/\//.test(x))
          if (typeof hit === 'string') return hit
        }
      }
      if (typeof rec.uri === 'string' && /^https?:\/\//.test(rec.uri)) return rec.uri
    }
    return undefined
  }

  let mediaKind: ParsedStoreMessage['mediaKind']
  let workId: string | undefined
  const attachments: InboundAttachment[] = []
  const awemeInfo = parsed?.aweme_info as Record<string, unknown> | undefined
  if (raw.msgType === 110 || raw.msgType === 8 || awemeInfo || parsed?.aweme_id || parsed?.itemId) {
    mediaKind = 'video-card'
    const aid = String(awemeInfo?.aweme_id ?? parsed?.aweme_id ?? parsed?.itemId ?? '').trim()
    if (aid) workId = aid
    const desc = String(awemeInfo?.desc ?? parsed?.desc ?? parsed?.title ?? '').trim()
    if (!text) {
      text = desc ? `[分享视频] ${desc.slice(0, 120)}` : '[分享视频]'
    }
    attachments.push({ kind: 'video-card', workId, label: desc || undefined, url: pickUrl(parsed?.cover_url ?? parsed?.cover) })
  } else if (raw.msgType === 27 || parsed?.image_url || parsed?.resource_url || parsed?.pic_url) {
    mediaKind = 'image'
    if (!text) text = '[图片]'
    const src = parsed?.resource_url ?? parsed?.image_url ?? parsed?.pic_url
    const skey = src && typeof src === 'object' ? String((src as Record<string, unknown>).skey ?? '') || undefined : undefined
    attachments.push({ kind: 'image', url: pickUrl(src), skey, encrypted: Boolean(skey) })
  } else if (raw.msgType === 501 || raw.msgType === 17 || raw.msgType === 109 || parsed?.audio_url || parsed?.voice_url) {
    mediaKind = 'voice'
    if (!text) text = '[语音]'
    attachments.push({ kind: 'voice', url: pickUrl(parsed?.resource_url ?? parsed?.audio_url ?? parsed?.voice_url) })
  } else if (raw.msgType === 5 || parsed?.sticker_type !== undefined || parsed?.display_name) {
    mediaKind = 'emoji'
    if (!text) text = parsed?.display_name ? `[表情:${String(parsed.display_name).slice(0, 20)}]` : '[表情]'
    attachments.push({
      kind: 'emoji',
      url: pickUrl(parsed?.url ?? parsed?.animate_url ?? parsed?.static_url ?? parsed?.resource_url),
      label: parsed?.display_name ? String(parsed.display_name).slice(0, 40) : undefined,
      stickerMeta: parsed,
    })
  }

  if (!text && !mediaKind) return null

  let at = now()
  if (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt > 0) {
    at = raw.createdAt < 1e12 ? raw.createdAt * 1000 : raw.createdAt
  } else if (typeof raw.createdAt === 'string' && raw.createdAt) {
    const ts = Date.parse(raw.createdAt)
    if (!Number.isNaN(ts)) at = ts
  }

  return {
    conversationId,
    isGroup: raw.isGroup === true,
    conversationName: raw.conversationName?.trim() || undefined,
    seq,
    senderId,
    senderName: raw.senderName?.trim() || undefined,
    text,
    mentionedUserIds: [...mentionSet],
    mediaKind,
    attachments: attachments.length ? attachments : undefined,
    workId,
    at,
  }
}

/** 将解析后的内存 Store 消息转成标准 ChannelEvent（与轮询侧事件 ID 格式一致，天然去重）。 */
export function buildChatStoreChannelEvent(msg: ParsedStoreMessage, avatarUid: string): ChannelEvent | null {
  if (avatarUid && msg.senderId === avatarUid) return null
  if (msg.isGroup) {
    const mentioned = classifyMention(msg.mentionedUserIds, avatarUid)
    return {
      id: `group:${msg.conversationId}:seq:${msg.seq}`,
      type: mentioned ? 'group.mention' : 'group.received',
      at: msg.at,
      receivedBy: 'avatar',
      sendAs: 'avatar',
      actorId: msg.senderId || undefined,
      actorName: msg.senderName,
      groupId: msg.conversationId,
      seq: msg.seq,
      workId: msg.workId,
      text: msg.text,
      attachments: msg.attachments,
      mentionedUserIds: msg.mentionedUserIds.length ? msg.mentionedUserIds : undefined,
      confidence: 'high',
      locator: mentioned ? 'mention' : 'group',
      source: 'ws',
    }
  }
  return {
    id: `dm:${msg.conversationId}:seq:${msg.seq}`,
    type: 'dm.received',
    at: msg.at,
    receivedBy: 'avatar',
    sendAs: 'avatar',
    actorId: msg.senderId || undefined,
    actorName: msg.senderName,
    conversationId: msg.conversationId,
    seq: msg.seq,
    workId: msg.workId,
    text: msg.text,
    attachments: msg.attachments,
    mentionedUserIds: msg.mentionedUserIds.length ? msg.mentionedUserIds : undefined,
    confidence: 'high',
    locator: 'seq',
    source: 'ws',
  }
}

/**
 * 纯内存读取 `/chat` 会话列表（零 DOM 滚动与点击，通常 < 5ms）。
 * 同时覆盖主列表（conversationMap）与陌生人折叠箱（strangerConversationMap）。
 */
export function readConversationSnapshotScript(limit = 30): string {
  return `(() => {
    try {
      const cs = window.conversationStore;
      if (!cs || !cs.conversationMap) return JSON.stringify({ ok: false, reason: 'store_unavailable' });
      const uis = window.userInfoStore;
      const resolveNick = (uid, secUid) => {
        try {
          if (uis && secUid && typeof uis.getUserBySecUid === 'function') {
            const u = uis.getUserBySecUid(secUid);
            if (u && (u.remarkName || u.nickname)) return String(u.remarkName || u.nickname);
          }
          if (uis && uis.usersInfoMap && typeof uis.usersInfoMap.values === 'function') {
            for (const u of uis.usersInfoMap.values()) {
              if (u && (String(u.uid || '') === String(uid || '') || (secUid && u.secUid === secUid))) {
                if (u.remarkName || u.nickname) return String(u.remarkName || u.nickname);
              }
            }
          }
        } catch {}
        return '';
      };
      const collect = (m) => {
        if (!m || typeof m.entries !== 'function') return [];
        const out = [];
        for (const [id, conv] of m.entries()) {
          if (!conv || !id) continue;
          const lm = conv.lastMessage || null;
          const isGroup = conv.type === 2;
          const peerUid = String(conv.toParticipantUserId || '');
          const peerSec = String(conv.toParticipantSecUserId || conv._toParticipantSecUserId || '');
          const name = isGroup
            ? String((conv.coreInfo && conv.coreInfo.name) || '')
            : (resolveNick(peerUid, peerSec) || String((conv.coreInfo && conv.coreInfo.name) || ''));
          const updatedMs = conv.updatedAt ? Date.parse(String(conv.updatedAt)) || Number(conv.updatedAt) || 0 : 0;
          out.push({
            conversationId: String(id),
            name: name.replace(/\\s+/g, ' ').trim() || undefined,
            isGroup,
            unread: typeof conv.unreadCount === 'number' ? conv.unreadCount : undefined,
            lastMessageId: lm ? String(lm.serverId || lm.id || '') : '',
            lastSenderId: lm ? String(lm.sender || '') : '',
            updatedMs,
          });
        }
        return out;
      };
      const merged = new Map();
      for (const row of [...collect(cs.conversationMap), ...collect(cs.strangerConversationMap)]) {
        const prev = merged.get(row.conversationId);
        if (!prev || row.updatedMs > prev.updatedMs) merged.set(row.conversationId, row);
      }
      const items = [...merged.values()]
        .sort((a, b) => b.updatedMs - a.updatedMs)
        .slice(0, ${Math.max(1, Math.min(200, Math.floor(limit)))})
        .map(({ updatedMs: _u, ...rest }) => rest);
      return JSON.stringify({ ok: true, total: merged.size, items });
    } catch (e) {
      return JSON.stringify({ ok: false, reason: String(e && e.message || e) });
    }
  })()`
}

/**
 * 注入页内只读监听器：挂载 MobX `observe_()` + 1.5s 纯内存 diff，
 * 只要任一会话 `lastMessage.serverId` 推进，立刻通过 `window.__dybotChatPush` 推送给 Node。
 * 绝不修改任何抖音请求或签名逻辑。
 */
export function installChatStoreObserverScript(diffIntervalMs = 1500): string {
  return `(() => {
    try {
      if (typeof window.__dybotChatObserverStop === 'function') {
        try { window.__dybotChatObserverStop(); } catch {}
      }
      const cs = window.conversationStore;
      if (!cs || !cs.conversationMap) return JSON.stringify({ ok: false, reason: 'store_unavailable' });
      const uis = window.userInfoStore;
      const seen = new Map();
      const resolveNick = (uid, secUid) => {
        try {
          if (uis && secUid && typeof uis.getUserBySecUid === 'function') {
            const u = uis.getUserBySecUid(secUid);
            if (u && (u.remarkName || u.nickname)) return String(u.remarkName || u.nickname);
          }
          if (uis && uis.usersInfoMap && typeof uis.usersInfoMap.values === 'function') {
            for (const u of uis.usersInfoMap.values()) {
              if (u && String(u.uid || '') === String(uid || '')) {
                if (u.remarkName || u.nickname) return String(u.remarkName || u.nickname);
              }
            }
          }
        } catch {}
        return '';
      };
      const extract = (id, conv) => {
        const lm = conv && conv.lastMessage;
        if (!lm) return null;
        const seq = String(lm.serverId || lm.id || '');
        if (!seq) return null;
        let ext = undefined;
        try {
          if (lm.ext && typeof lm.ext === 'object') {
            ext = {
              's:mentioned_users': lm.ext['s:mentioned_users'],
              'a:mentioned_uids': lm.ext['a:mentioned_uids'],
              'a:is_server': lm.ext['a:is_server'],
            };
          }
        } catch {}
        return {
          conversationId: String(id),
          isGroup: conv.type === 2,
          conversationName: String((conv.coreInfo && conv.coreInfo.name) || ''),
          seq,
          senderId: String(lm.sender || ''),
          senderName: resolveNick(lm.sender, lm.secSender),
          msgType: Number(lm.type || 0),
          createdAt: lm.createdAt,
          content: typeof lm.content === 'string' ? lm.content.slice(0, 8000) : '',
          ext,
          mentionedUsers: Array.isArray(lm.mentionedUsers) ? lm.mentionedUsers : undefined,
        };
      };
      const maps = [cs.conversationMap, cs.strangerConversationMap].filter((m) => m && typeof m.entries === 'function');
      // 初始播种：记录当前已有最新 seq，避免挂载瞬间重放历史会话
      for (const m of maps) {
        for (const [id, conv] of m.entries()) {
          const lm = conv && conv.lastMessage;
          const seq = lm ? String(lm.serverId || lm.id || '') : '';
          if (seq) seen.set(String(id), seq);
        }
      }
      const checkConv = (id, conv) => {
        if (!id || !conv) return;
        const key = String(id);
        const lm = conv.lastMessage;
        const seq = lm ? String(lm.serverId || lm.id || '') : '';
        if (!seq) return;
        const prev = seen.get(key);
        if (prev && seq <= prev) return;
        seen.set(key, seq);
        const payload = extract(key, conv);
        if (payload && typeof window.__dybotChatPush === 'function') {
          try { window.__dybotChatPush(JSON.stringify(payload)); } catch {}
        }
      };
      const scanAll = () => {
        for (const m of maps) {
          try {
            for (const [id, conv] of m.entries()) checkConv(id, conv);
          } catch {}
        }
      };
      const disposers = [];
      for (const m of maps) {
        if (typeof m.observe_ === 'function') {
          try {
            const off = m.observe_((change) => {
              if (!change) return;
              if (change.type === 'add' || change.type === 'update') {
                checkConv(change.name, change.newValue);
              }
            });
            if (typeof off === 'function') disposers.push(off);
          } catch {}
        }
      }
      const timer = setInterval(scanAll, ${Math.max(500, Math.floor(diffIntervalMs))});
      window.__dybotChatObserverStop = () => {
        clearInterval(timer);
        for (const off of disposers) { try { off(); } catch {} }
        window.__dybotChatObserverStop = undefined;
      };
      return JSON.stringify({ ok: true, seeded: seen.size, maps: maps.length });
    } catch (e) {
      return JSON.stringify({ ok: false, reason: String(e && e.message || e) });
    }
  })()`
}

export async function readConversationSnapshot(page: Page, limit = 30): Promise<ConversationRow[] | null> {
  try {
    const raw = await page.evaluate(readConversationSnapshotScript(limit))
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!parsed || parsed.ok !== true || !Array.isArray(parsed.items)) return null
    return (parsed.items as Array<Record<string, unknown>>)
      .map((it) => ({
        conversationId: String(it.conversationId ?? ''),
        name: it.name ? String(it.name) : undefined,
        isGroup: it.isGroup === true,
        ...(typeof it.unread === 'number' ? { unread: it.unread } : {}),
        ...(it.lastMessageId ? { lastMessageId: String(it.lastMessageId) } : {}),
        ...(it.lastSenderId ? { lastSenderId: String(it.lastSenderId) } : {}),
      }))
      .filter((r) => r.conversationId.length > 0)
  } catch {
    return null
  }
}

export interface ChatStoreObserverOptions {
  avatarUid: string
  diffIntervalMs?: number
  onEvent: (event: ChannelEvent) => void
  now?: () => number
}

const boundPages = new WeakSet<Page>()

/**
 * 抖音 Web `/chat` 内存 Store 实时监听管理器：
 * - 通过 Playwright `exposeBinding`（纯 CDP 绑定）接收实时推送；
 * - 页面 reload / 重新导航到 `/chat` 后自动重新挂载；
 * - 卸载时清除页内定时器与 MobX 监听。
 */
export class ChatStoreObserver {
  private readonly page: Page
  private readonly opts: ChatStoreObserverOptions
  private active = false
  private events = 0
  private seeded = 0
  private onLoadHandler?: () => void
  private retryTimer?: ReturnType<typeof setInterval>

  constructor(page: Page, opts: ChatStoreObserverOptions) {
    this.page = page
    this.opts = opts
  }

  async start(): Promise<boolean> {
    if (this.active) return true
    this.active = true
    if (!boundPages.has(this.page)) {
      try {
        await this.page.exposeBinding('__dybotChatPush', (_source, rawJson: string) => {
          this.handlePush(rawJson)
        })
        boundPages.add(this.page)
      } catch (e) {
        // 已在同一上下文注册过同名绑定时忽略重复注册报错
        if (!/already registered/i.test(String((e as Error)?.message ?? e))) {
          this.active = false
          return false
        }
        boundPages.add(this.page)
      }
    }
    this.onLoadHandler = () => {
      if (!this.active) return
      if (/\/chat(?:[/?#]|$)/.test(this.page.url())) {
        void this.installInPage()
      }
    }
    this.page.on('load', this.onLoadHandler)

    const installed = await this.installInPage()
    if (!installed) {
      // 首次加载尚未 hydrate 完成时每 5 秒重试挂载，直到成功
      this.retryTimer = setInterval(() => {
        if (!this.active) return
        if (!/\/chat(?:[/?#]|$)/.test(this.page.url())) return
        void this.installInPage().then((ok) => {
          if (ok && this.retryTimer) {
            clearInterval(this.retryTimer)
            this.retryTimer = undefined
          }
        })
      }, 5_000)
      this.retryTimer.unref?.()
    }
    return installed
  }

  private async installInPage(): Promise<boolean> {
    if (!this.active) return false
    try {
      const raw = await this.page.evaluate(installChatStoreObserverScript(this.opts.diffIntervalMs ?? 1500))
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
      if (parsed && parsed.ok === true) {
        this.seeded = Number(parsed.seeded ?? 0)
        return true
      }
      return false
    } catch {
      return false
    }
  }

  private handlePush(rawJson: string): void {
    if (!this.active || typeof rawJson !== 'string') return
    try {
      const raw = JSON.parse(rawJson) as RawStoreMessage
      const parsed = parseChatStoreMessage(raw, this.opts.now ?? (() => Date.now()))
      if (!parsed) return
      const event = buildChatStoreChannelEvent(parsed, this.opts.avatarUid)
      if (!event) return
      this.events += 1
      this.opts.onEvent(event)
    } catch {
      // 单条坏消息不阻断后续监听
    }
  }

  stats(): { active: boolean; events: number; seeded: number } {
    return { active: this.active, events: this.events, seeded: this.seeded }
  }

  async stop(): Promise<void> {
    this.active = false
    if (this.retryTimer) {
      clearInterval(this.retryTimer)
      this.retryTimer = undefined
    }
    if (this.onLoadHandler) {
      this.page.off('load', this.onLoadHandler)
      this.onLoadHandler = undefined
    }
    try {
      await this.page.evaluate('if (typeof window.__dybotChatObserverStop === "function") window.__dybotChatObserverStop()')
    } catch {
      // 页面可能已关闭
    }
  }
}
