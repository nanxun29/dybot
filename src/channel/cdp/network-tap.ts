import type { CdpLike } from './ws-observer.ts'
import type { CommentNode, NotificationRow } from '../contract.ts'

type TapKind = 'comment_list' | 'comment_reply' | 'notice'

interface PendingRequest {
  kind: TapKind
  url: string
  workId?: string
  commentId?: string
}

const DEFAULT_TTL_MS = 3 * 60_000
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024

interface RawCommentItem {
  cid?: string
  aweme_id?: string
  text?: string
  create_time?: number
  reply_comment_total?: number
  user?: { uid?: string; nickname?: string }
  text_extra?: Array<{ uid?: string; user_id?: string }>
  reply_comment?: RawCommentItem[] | null
}

function mapRawComment(raw: RawCommentItem): CommentNode | null {
  const commentId = String(raw.cid ?? '').trim()
  if (!commentId) return null
  const mentionIds = Array.isArray(raw.text_extra)
    ? raw.text_extra.map((t) => String(t?.uid ?? t?.user_id ?? '').trim()).filter(Boolean)
    : []
  const replies = Array.isArray(raw.reply_comment)
    ? raw.reply_comment.map(mapRawComment).filter((x): x is CommentNode => Boolean(x))
    : []
  const repliedAuthorIds = [...new Set(replies.map((r) => r.authorId).filter(Boolean))]
  return {
    commentId,
    authorId: String(raw.user?.uid ?? '').trim(),
    authorName: raw.user?.nickname ? String(raw.user.nickname) : undefined,
    text: String(raw.text ?? ''),
    at: typeof raw.create_time === 'number' ? raw.create_time * 1000 : undefined,
    replyCount: typeof raw.reply_comment_total === 'number' ? raw.reply_comment_total : replies.length || undefined,
    replies: replies.length ? replies : undefined,
    repliedAuthorIds: repliedAuthorIds.length ? repliedAuthorIds : undefined,
    mentionIds: mentionIds.length ? mentionIds : undefined,
  }
}

/** 解析抖音 Web `/aweme/v1/web/comment/list/` 或 `/comment/list/reply/` 响应 JSON。 */
export function parseCommentListPayload(json: unknown): { workId?: string; items: CommentNode[]; hasMore: boolean } {
  if (!json || typeof json !== 'object') return { items: [], hasMore: false }
  const obj = json as Record<string, unknown>
  const rawList = Array.isArray(obj.comments) ? (obj.comments as RawCommentItem[]) : []
  const seen = new Set<string>()
  const items: CommentNode[] = []
  let workId: string | undefined
  for (const raw of rawList) {
    if (!workId && raw?.aweme_id) workId = String(raw.aweme_id)
    const node = mapRawComment(raw)
    if (!node || seen.has(node.commentId)) continue
    seen.add(node.commentId)
    items.push(node)
  }
  return { workId, items, hasMore: obj.has_more === 1 || obj.has_more === true }
}

/**
 * 解析抖音 Web `/aweme/v1/web/notice/` 响应 JSON。
 * 相比 DOM 通知面板，直接拿到精确 `aweme_id` 与 `comment.cid`（补齐他人作品 @ 的可定位 ID）。
 */
export function parseNoticePayload(json: unknown): NotificationRow[] {
  if (!json || typeof json !== 'object') return []
  const obj = json as Record<string, unknown>
  const rawLists: unknown[] = []
  if (Array.isArray(obj.notice_list)) rawLists.push(...obj.notice_list)
  if (Array.isArray(obj.notice_lists)) {
    for (const group of obj.notice_lists) {
      if (group && typeof group === 'object' && Array.isArray((group as Record<string, unknown>).notice_list)) {
        rawLists.push(...((group as Record<string, unknown>).notice_list as unknown[]))
      }
    }
  }
  const out: NotificationRow[] = []
  for (const item of rawLists) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const createTime = typeof rec.create_time === 'number' ? rec.create_time * 1000 : undefined
    const atObj = rec.at as Record<string, unknown> | undefined
    const commentObj = rec.comment as Record<string, unknown> | undefined
    const followObj = rec.follow as Record<string, unknown> | undefined
    const diggObj = rec.digg as Record<string, unknown> | undefined

    if (atObj && typeof atObj === 'object') {
      const user = (atObj.user_info ?? atObj.user) as Record<string, unknown> | undefined
      const aweme = atObj.aweme as Record<string, unknown> | undefined
      const cmt = atObj.comment as Record<string, unknown> | undefined
      const workId = String(aweme?.aweme_id ?? atObj.aweme_id ?? '').trim() || undefined
      const commentId = String(cmt?.cid ?? atObj.comment_id ?? '').trim() || undefined
      const parentCommentId = String(cmt?.reply_id ?? cmt?.reply_to_reply_id ?? '').trim() || undefined
      out.push({
        kind: 'mention',
        at: createTime,
        actorId: String(user?.uid ?? '').trim() || undefined,
        actorName: user?.nickname ? String(user.nickname) : undefined,
        workId,
        commentId,
        parentCommentId: parentCommentId && parentCommentId !== '0' ? parentCommentId : undefined,
        text: String(atObj.content ?? cmt?.text ?? '').trim() || undefined,
        hasLocator: Boolean(workId && commentId),
      })
      continue
    }

    if (commentObj && typeof commentObj === 'object') {
      const cmt = (commentObj.comment ?? commentObj) as Record<string, unknown>
      const user = cmt.user as Record<string, unknown> | undefined
      const aweme = commentObj.aweme as Record<string, unknown> | undefined
      const workId = String(aweme?.aweme_id ?? cmt.aweme_id ?? '').trim() || undefined
      const commentId = String(cmt.cid ?? '').trim() || undefined
      const parentCommentId = String(cmt.reply_id ?? cmt.reply_to_reply_id ?? '').trim() || undefined
      out.push({
        kind: 'comment_reply',
        at: createTime,
        actorId: String(user?.uid ?? '').trim() || undefined,
        actorName: user?.nickname ? String(user.nickname) : undefined,
        workId,
        commentId,
        parentCommentId: parentCommentId && parentCommentId !== '0' ? parentCommentId : undefined,
        text: String(cmt.text ?? '').trim() || undefined,
        hasLocator: Boolean(workId && commentId),
      })
      continue
    }

    if (followObj && typeof followObj === 'object') {
      const user = (followObj.from_user ?? followObj.user) as Record<string, unknown> | undefined
      out.push({
        kind: 'follow',
        at: createTime,
        actorId: String(user?.uid ?? '').trim() || undefined,
        actorName: user?.nickname ? String(user.nickname) : undefined,
        hasLocator: false,
      })
      continue
    }

    if (diggObj && typeof diggObj === 'object') {
      const users = Array.isArray(diggObj.from_user) ? (diggObj.from_user as Array<Record<string, unknown>>) : []
      const first = users[0]
      const aweme = diggObj.aweme as Record<string, unknown> | undefined
      out.push({
        kind: 'like',
        at: createTime,
        actorId: String(first?.uid ?? '').trim() || undefined,
        actorName: first?.nickname ? String(first.nickname) : undefined,
        workId: String(aweme?.aweme_id ?? '').trim() || undefined,
        hasLocator: false,
      })
    }
  }
  return out
}

export function classifyTapUrl(rawUrl: string): PendingRequest | null {
  try {
    const u = new URL(rawUrl)
    if (!/(^|\.)douyin\.com$/i.test(u.hostname)) return null
    const path = u.pathname
    if (/\/aweme\/v1\/web\/comment\/list\/reply\/?$/i.test(path)) {
      return {
        kind: 'comment_reply',
        url: rawUrl,
        workId: u.searchParams.get('item_id') || u.searchParams.get('aweme_id') || undefined,
        commentId: u.searchParams.get('comment_id') || undefined,
      }
    }
    if (/\/aweme\/v1\/web\/comment\/list\/?$/i.test(path)) {
      return {
        kind: 'comment_list',
        url: rawUrl,
        workId: u.searchParams.get('aweme_id') || undefined,
      }
    }
    if (/\/aweme\/v1\/web\/notice\/?$/i.test(path) || /\/aweme\/v1\/web\/notice\/merge\/?$/i.test(path)) {
      return { kind: 'notice', url: rawUrl }
    }
    return null
  } catch {
    return null
  }
}

export interface NetworkTapOptions {
  ttlMs?: number
  maxBodyBytes?: number
  now?: () => number
}

/**
 * CDP Network 只读响应旁路捕获器：
 * 复用现有 CDPSession，只读页面自己带签名拉取的 JSON 响应，绝不伪造签名或修改请求。
 */
export class NetworkResponseTap {
  private readonly ttlMs: number
  private readonly maxBodyBytes: number
  private readonly now: () => number
  private readonly pending = new Map<string, PendingRequest>()
  private readonly commentsCache = new Map<string, { items: CommentNode[]; capturedAt: number; hasMore: boolean }>()
  private readonly threadCache = new Map<string, { items: CommentNode[]; capturedAt: number }>()
  private noticesCache: { items: NotificationRow[]; capturedAt: number } | undefined
  private readonly offs: Array<() => void> = []
  private counters = { totalResponses: 0, commentsCaptured: 0, threadsCaptured: 0, noticesCaptured: 0 }

  constructor(opts: NetworkTapOptions = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.now = opts.now ?? (() => Date.now())
  }

  attach(client: CdpLike): () => void {
    const off = client.on((e) => {
      if (e.method === 'Network.responseReceived') {
        const requestId = String(e.params.requestId ?? '')
        const resp = (e.params.response ?? {}) as { url?: string; status?: number }
        if (!requestId || !resp.url || (resp.status && resp.status >= 400)) return
        const classified = classifyTapUrl(resp.url)
        if (!classified) return
        this.pending.set(requestId, classified)
        // 防内存泄漏：保留最近 200 条未完成请求
        if (this.pending.size > 200) {
          const oldest = this.pending.keys().next().value
          if (oldest) this.pending.delete(oldest)
        }
        return
      }
      if (e.method === 'Network.loadingFailed') {
        const requestId = String(e.params.requestId ?? '')
        this.pending.delete(requestId)
        return
      }
      if (e.method === 'Network.loadingFinished') {
        const requestId = String(e.params.requestId ?? '')
        const meta = this.pending.get(requestId)
        if (!meta) return
        this.pending.delete(requestId)
        void this.consumeBody(client, requestId, meta)
      }
    })
    this.offs.push(off)
    return off
  }

  private async consumeBody(client: CdpLike, requestId: string, meta: PendingRequest): Promise<void> {
    try {
      const res = (await client.send('Network.getResponseBody', { requestId })) as {
        body?: string
        base64Encoded?: boolean
      }
      if (!res?.body) return
      const text = res.base64Encoded ? Buffer.from(res.body, 'base64').toString('utf8') : res.body
      if (Buffer.byteLength(text, 'utf8') > this.maxBodyBytes) return
      const json = JSON.parse(text)
      const ts = this.now()
      this.counters.totalResponses += 1

      if (meta.kind === 'comment_list') {
        const parsed = parseCommentListPayload(json)
        const workId = meta.workId || parsed.workId
        if (!workId || !parsed.items.length) return
        const prev = this.commentsCache.get(workId)
        const merged = new Map<string, CommentNode>()
        // 新抓到的优先，若同一作品 15 秒内分页加载则合并去重
        if (prev && ts - prev.capturedAt < 15_000) {
          for (const c of prev.items) merged.set(c.commentId, c)
        }
        for (const c of parsed.items) merged.set(c.commentId, c)
        this.commentsCache.set(workId, { items: [...merged.values()], capturedAt: ts, hasMore: parsed.hasMore })
        this.counters.commentsCaptured += parsed.items.length
        return
      }

      if (meta.kind === 'comment_reply') {
        const parsed = parseCommentListPayload(json)
        const workId = meta.workId || parsed.workId
        if (!workId || !meta.commentId || !parsed.items.length) return
        const key = `${workId}:${meta.commentId}`
        this.threadCache.set(key, { items: parsed.items, capturedAt: ts })
        this.counters.threadsCaptured += parsed.items.length
        return
      }

      if (meta.kind === 'notice') {
        const rows = parseNoticePayload(json)
        if (!rows.length) return
        this.noticesCache = { items: rows, capturedAt: ts }
        this.counters.noticesCaptured += rows.length
      }
    } catch {
      // 旁路解析异常静默忽略，绝不影响主流程
    }
  }

  getComments(workId: string, maxAgeMs = this.ttlMs): { items: CommentNode[]; capturedAt: number; hasMore: boolean } | undefined {
    const entry = this.commentsCache.get(workId)
    if (!entry) return undefined
    if (this.now() - entry.capturedAt > maxAgeMs) return undefined
    return entry
  }

  getThread(workId: string, commentId: string, maxAgeMs = this.ttlMs): { items: CommentNode[]; capturedAt: number } | undefined {
    const entry = this.threadCache.get(`${workId}:${commentId}`)
    if (!entry) return undefined
    if (this.now() - entry.capturedAt > maxAgeMs) return undefined
    return entry
  }

  getNotifications(limit = 20, maxAgeMs = this.ttlMs): { items: NotificationRow[]; capturedAt: number } | undefined {
    if (!this.noticesCache) return undefined
    if (this.now() - this.noticesCache.capturedAt > maxAgeMs) return undefined
    return { items: this.noticesCache.items.slice(0, limit), capturedAt: this.noticesCache.capturedAt }
  }

  stats(): { totalResponses: number; commentsCaptured: number; threadsCaptured: number; noticesCaptured: number } {
    return { ...this.counters }
  }

  stop(): void {
    for (const off of this.offs) off()
    this.offs.length = 0
    this.pending.clear()
  }
}
