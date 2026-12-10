import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { AccountRole, ChannelEvent, InboundAttachment, MediaRef, Outbound, SendReceipt } from '../types.ts'
import {
  NotSupportedError,
  OwnerReadOnlyError,
  type ChannelStatus,
  type ChatMessage,
  type CommentContextResult,
  type CommentNode,
  type CommentPage,
  type ConversationRow,
  type DouyinChannel,
  type DownloadedWorkMedia,
  type Frame,
  type NotificationRow,
  type UserProfile,
  type WorkMeta,
} from './contract.ts'
import { classifyMention } from '../runtime/mention.ts'
import { extractFrames as runExtractFrames, extractFramesAt, planExtraction, type Runner } from '../media/frames.ts'
import { planAudioExtraction } from '../media/audio.ts'
import type { FallbackSender } from './cdp-im-fallback.ts'

export interface SpiderChannelOptions {
  role: AccountRole
  endpoint: string
  avatarUid?: string
  avatarNickname?: string
  framesDir?: string
  maxVideoDurationSeconds?: number
  frameRunner?: Runner
  timeoutMs?: number
  /** 测试可注入假 fetch，生产默认使用全局 fetch */
  fetchImpl?: typeof fetch
  /** 是否开启 SSE 实时推送监听（默认 avatar 开启） */
  enableEvents?: boolean
  /** 当 IM 发信触发 E_IM_RISK_8610 或群聊缺少 ticket 时的浏览器 CDP 兜底发送器（仅 avatar 允许） */
  imFallbackSender?: FallbackSender
  /** 触发 E_IM_RISK_8610 后的协议发信冷却期（毫秒，默认 10 分钟内直走浏览器兜底，避免反复撞 8610） */
  imRiskCooldownMs?: number
  now?: () => number
}

export interface SpiderChannelHandle {
  channel: DouyinChannel & { push(event: ChannelEvent): void }
  stats(): { frames: number; dropped: number; connections: number; byChannel: Record<string, number> }
  close(): Promise<void>
}

interface SpiderEventPayload {
  type?: string
  conversationId?: string
  groupId?: string
  isGroup?: boolean
  seq?: string
  senderId?: string
  senderName?: string
  text?: string
  mentionedUserIds?: string[]
  workId?: string
  attachments?: InboundAttachment[]
  at?: number
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textMentionsNickname(text: string, nickname?: string): boolean {
  const nick = (nickname ?? '').trim()
  if (!nick || !text) return false
  const re = new RegExp(`@${escapeRegExp(nick)}(?:\\s|$|[，。！？、：:,.!?\\n])`)
  return re.test(text)
}

/** 将 DouYin_Spider sidecar SSE 推送的原始消息转换为标准 ChannelEvent。 */
export function mapSpiderSseEvent(
  raw: SpiderEventPayload,
  role: AccountRole,
  avatarUid: string,
  now = Date.now,
  avatarNickname?: string,
): ChannelEvent | null {
  const seq = String(raw.seq ?? '').trim()
  const senderId = String(raw.senderId ?? '').trim()
  const isGroup = raw.isGroup === true || Boolean(raw.groupId && !raw.conversationId)
  const convId = String(isGroup ? (raw.groupId ?? raw.conversationId ?? '') : (raw.conversationId ?? '')).trim()
  if (!convId || !seq) return null
  if (avatarUid && senderId === avatarUid) return null
  const text = String(raw.text ?? '').trim()
  const attachments = Array.isArray(raw.attachments) && raw.attachments.length ? raw.attachments : undefined
  if (!text && !attachments) return null
  const mentions = Array.isArray(raw.mentionedUserIds) ? raw.mentionedUserIds.map(String).filter(Boolean) : []
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : now()

  if (isGroup) {
    let mentioned = classifyMention(mentions, avatarUid)
    if (!mentioned && textMentionsNickname(text, avatarNickname)) {
      mentioned = true
      if (avatarUid && !mentions.includes(avatarUid)) mentions.push(avatarUid)
    }
    return {
      id: `group:${convId}:seq:${seq}`,
      type: mentioned ? 'group.mention' : 'group.received',
      at,
      receivedBy: role,
      sendAs: 'avatar',
      actorId: senderId || undefined,
      actorName: raw.senderName,
      groupId: convId,
      seq,
      workId: raw.workId,
      text: text || undefined,
      attachments,
      mentionedUserIds: mentions.length ? mentions : undefined,
      confidence: 'high',
      locator: mentioned ? 'mention' : 'group',
      source: 'ws',
    }
  }
  return {
    id: `dm:${convId}:seq:${seq}`,
    type: 'dm.received',
    at,
    receivedBy: role,
    sendAs: 'avatar',
    actorId: senderId || undefined,
    actorName: raw.senderName,
    conversationId: convId,
    seq,
    workId: raw.workId,
    text: text || undefined,
    attachments,
    mentionedUserIds: mentions.length ? mentions : undefined,
    confidence: 'high',
    locator: 'seq',
    source: 'ws',
  }
}

/**
 * 可选 `DouYin_Spider` Python Sidecar 适配器（仅实现 DouyinChannel 契约，上层 Pipeline/DSH/面板零改动）。
 * 约束：
 * - Owner 角色任何写操作在发 HTTP 前即抛出 OwnerReadOnlyError（D2 硬红线）；
 * - 遇到 403/滑块/空响应/Cookie 失效明确返回 failed 错误码，绝不盲目重试；
 * - SSE 实时事件通过 subscribe() 推入 WatcherBus，共享游标与 event_keys 幂等去重。
 */
export function createSpiderChannel(opts: SpiderChannelOptions): SpiderChannelHandle {
  const baseUrl = opts.endpoint.replace(/\/+$/, '')
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? 20_000
  const sendTimeoutMs = opts.timeoutMs ?? 35_000
  const now = opts.now ?? (() => Date.now())
  const imRiskCooldownMs = opts.imRiskCooldownMs ?? 10 * 60_000
  const handlers = new Set<(e: ChannelEvent) => void>()
  let frames = 0
  let connected = false
  let closed = false
  let imRiskUntil = 0
  let friendsCache: { at: number; uids: string[] } | undefined
  const FRIENDS_TTL_MS = 5 * 60_000
  // 抽帧刚下载的本地临时 mp4 短暂保留 45s，供紧随其后的音轨提取复用（避免同一视频下载两遍）
  const recentVideos = new Map<string, { path: string; timer: ReturnType<typeof setTimeout> }>()
  const clearRecentVideo = (workId: string, deleteFile = true) => {
    const entry = recentVideos.get(workId)
    if (!entry) return
    clearTimeout(entry.timer)
    recentVideos.delete(workId)
    if (deleteFile) {
      try {
        unlinkSync(entry.path)
      } catch {
        /* ignore */
      }
    }
  }
  const stashRecentVideo = (workId: string, filePath: string) => {
    clearRecentVideo(workId, true)
    const timer = setTimeout(() => clearRecentVideo(workId, true), 45_000)
    timer.unref?.()
    recentVideos.set(workId, { path: filePath, timer })
  }
  let sseAbort: AbortController | undefined
  let sseReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let sseTimer: ReturnType<typeof setTimeout> | undefined

  const requestJson = async <T = Record<string, unknown>>(
    path: string,
    init?: RequestInit,
    overrideTimeoutMs?: number,
  ): Promise<T> => {
    const url = `${baseUrl}${path}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), overrideTimeoutMs ?? timeoutMs)
    try {
      const res = await fetchFn(url, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
        signal: controller.signal,
      })
      const text = await res.text()
      let body: Record<string, unknown> = {}
      try {
        body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
      } catch {
        throw new NotSupportedError(`spider 响应非 JSON (HTTP ${res.status})`)
      }
      if (!res.ok) {
        const code = String(body.code ?? `HTTP_${res.status}`)
        const msg = String(body.error ?? body.detail ?? `HTTP ${res.status}`)
        throw new NotSupportedError(`spider(${code}): ${msg}`)
      }
      return body as T
    } catch (e) {
      if (controller.signal.aborted) {
        const err = new Error(`spider 请求超时 (${overrideTimeoutMs ?? timeoutMs}ms)`)
        err.name = 'AbortError'
        throw err
      }
      throw e
    } finally {
      clearTimeout(timer)
    }
  }

  const push = (event: ChannelEvent) => {
    frames += 1
    for (const h of handlers) h(event)
  }

  const startSseLoop = () => {
    if (closed || opts.enableEvents === false || opts.role === 'owner') return
    let backoffMs = 1_500
    const connect = async () => {
      if (closed) return
      sseAbort = new AbortController()
      try {
        const res = await fetchFn(`${baseUrl}/events?role=${encodeURIComponent(opts.role)}`, {
          headers: { accept: 'text/event-stream' },
          signal: sseAbort.signal,
        })
        if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`)
        connected = true
        backoffMs = 1_500
        const reader = res.body.getReader()
        sseReader = reader
        const decoder = new TextDecoder()
        let buf = ''
        while (!closed) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let idx: number
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const dataLines = block
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim())
            if (!dataLines.length) continue
            try {
              const payload = JSON.parse(dataLines.join('\n')) as SpiderEventPayload
              const evt = mapSpiderSseEvent(payload, opts.role, opts.avatarUid ?? '', now, opts.avatarNickname)
              if (evt) push(evt)
            } catch {
              // 忽略单条损坏帧或心跳
            }
          }
        }
      } catch {
        // 断线自动指数退避重连
      } finally {
        sseReader = undefined
        connected = false
        if (!closed) {
          sseTimer = setTimeout(() => { void connect() }, backoffMs)
          sseTimer.unref?.()
          backoffMs = Math.min(30_000, backoffMs * 2)
        }
      }
    }
    void connect()
  }

  startSseLoop()

  const channel: DouyinChannel & { push(event: ChannelEvent): void } = {
    backend: 'spider',
    role: opts.role,
    readOnly: opts.role === 'owner',

    async status(): Promise<ChannelStatus> {
      try {
        const r = await requestJson<{ ok?: boolean; loggedIn?: boolean; note?: string }>(
          `/health?role=${encodeURIComponent(opts.role)}`,
        )
        return {
          role: opts.role,
          loggedIn: r.loggedIn === true,
          browser: r.ok === true ? 'up' : 'down',
          transport: 'remote-cdp',
          passiveListening: connected,
          eventSource: connected ? 'ws' : 'poll',
          note: r.note || 'DouYin_Spider Python Sidecar（可选协议后端）',
        }
      } catch (e) {
        return {
          role: opts.role,
          loggedIn: false,
          browser: 'down',
          transport: 'remote-cdp',
          passiveListening: false,
          eventSource: 'poll',
          note: `DouYin_Spider 不可达：${(e as Error).message}`,
        }
      }
    },

    async listComments({ workId, cursor, limit = 20 }): Promise<CommentPage> {
      const qs = new URLSearchParams({ role: opts.role, workId, limit: String(limit) })
      if (cursor) qs.set('cursor', cursor)
      const r = await requestJson<{ items?: CommentNode[]; cursor?: string; hasMore?: boolean }>(`/comments?${qs}`)
      return { workId, items: r.items ?? [], cursor: r.cursor, hasMore: r.hasMore === true }
    },

    async readThread({ workId, commentId }): Promise<CommentNode[]> {
      const qs = new URLSearchParams({ role: opts.role, workId, commentId })
      const r = await requestJson<{ items?: CommentNode[] }>(`/comments/replies?${qs}`)
      return r.items ?? []
    },

    async getCommentContext({ workId, commentId }): Promise<CommentContextResult> {
      const qs = new URLSearchParams({ role: opts.role, workId, commentId })
      const r = await requestJson<{
        parentComment?: CommentNode | null
        targetComment?: CommentNode | null
        replies?: CommentNode[]
      }>(`/comments/context?${qs}`)
      return {
        parentComment: r.parentComment ?? undefined,
        targetComment: r.targetComment ?? undefined,
        replies: r.replies ?? [],
      }
    },

    async downloadWorkMedia({
      workId,
      imageIndices,
      sendVideo = false,
      preferLiveVideo = true,
      maxVideoBytes = 25 * 1024 * 1024,
    }): Promise<DownloadedWorkMedia[]> {
      const dir = opts.framesDir ?? join(tmpdir(), 'dybot-spider-frames')
      mkdirSync(dir, { recursive: true })
      const safeWork = workId.replace(/[^a-zA-Z0-9_-]/g, '') || 'work'
      const prefix = `${safeWork}_${randomUUID().slice(0, 8)}`

      const downloadStreamToMp4 = async (streamUrl: string, tag: string): Promise<DownloadedWorkMedia> => {
        const streamQs = new URLSearchParams({ role: opts.role, url: streamUrl })
        const controller = new AbortController()
        const dlTimer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 45_000))
        let buf: Buffer
        try {
          const res = await fetchFn(`${baseUrl}/media/stream?${streamQs}`, { signal: controller.signal })
          if (!res.ok) throw new Error(`视频流下载失败（HTTP ${res.status}）`)
          buf = Buffer.from(await res.arrayBuffer())
        } finally {
          clearTimeout(dlTimer)
        }
        if (!buf.length) throw new Error('视频流为空')
        if (buf.length > maxVideoBytes) {
          throw new Error(
            `视频体积 ${(buf.length / 1024 / 1024).toFixed(1)}MB 超过私信直传上限 ${(maxVideoBytes / 1024 / 1024).toFixed(0)}MB，建议改发作品分享卡片或指定秒数截帧`,
          )
        }
        const localPath = join(dir, `${prefix}_${tag}.mp4`)
        writeFileSync(localPath, buf)
        return { kind: 'video', localPath, mime: 'video/mp4', bytes: buf.length, label: tag }
      }

      const qs = new URLSearchParams({ role: opts.role, workId })
      const detail = await requestJson<{
        work?: WorkMeta & { isImageAlbum?: boolean; imageCount?: number }
        media?: MediaRef[]
      }>(`/work?${qs}`)
      const media = detail.media ?? []
      const videoRef = media.find((m) => m.kind === 'video' && m.url)
      const imageRefs = media.filter((m) => m.kind === 'image' && (m.url || m.liveVideoUrl))

      if (sendVideo) {
        if (!videoRef?.url) {
          // 图文混排合集若未指定序号但含实况/嵌入视频，取第一个视频项兜底
          const firstLive = imageRefs.find((m) => m.liveVideoUrl)
          if (firstLive?.liveVideoUrl) {
            return [await downloadStreamToMp4(firstLive.liveVideoUrl, 'album_vid_1')]
          }
          throw new Error('该作品不是视频（可能为纯图集），请改用 imageIndices 指定第几张图')
        }
        const cached = recentVideos.get(workId)
        if (cached && existsSync(cached.path)) {
          const st = statSync(cached.path)
          if (st.size > maxVideoBytes) {
            throw new Error(
              `视频体积 ${(st.size / 1024 / 1024).toFixed(1)}MB 超过私信直传上限 ${(maxVideoBytes / 1024 / 1024).toFixed(0)}MB，建议改发作品分享卡片或指定秒数截帧`,
            )
          }
          return [{ kind: 'video', localPath: cached.path, mime: 'video/mp4', bytes: st.size, label: 'work_video' }]
        }
        return [await downloadStreamToMp4(videoRef.url, 'work_video')]
      }

      if (imageIndices?.length && imageRefs.length) {
        const out: DownloadedWorkMedia[] = []
        const seen = new Set<number>()
        for (const rawIdx of imageIndices) {
          const idx1 = Math.trunc(Number(rawIdx))
          if (!Number.isFinite(idx1) || idx1 < 1 || idx1 > imageRefs.length || seen.has(idx1)) continue
          seen.add(idx1)
          const ref = imageRefs[idx1 - 1]!
          if (preferLiveVideo && ref.liveVideoUrl) {
            out.push(await downloadStreamToMp4(ref.liveVideoUrl, `live_${idx1}`))
            continue
          }
          if (!ref.url) continue
          const fetched = await channel.fetchAttachmentBytes!({ url: ref.url })
          if (!fetched.ok) continue
          const mime = fetched.mediaType || 'image/jpeg'
          if ((mime === 'image/webp' || mime === 'image/gif') && opts.frameRunner) {
            const rawPath = join(dir, `${prefix}_raw_${idx1}.${mime === 'image/gif' ? 'gif' : 'webp'}`)
            const jpgPath = join(dir, `${prefix}_img_${idx1}.jpg`)
            try {
              writeFileSync(rawPath, fetched.data)
              const conv = await opts.frameRunner([
                '-hide_banner',
                '-loglevel',
                'error',
                '-i',
                rawPath,
                '-frames:v',
                '1',
                '-q:v',
                '3',
                '-y',
                jpgPath,
              ])
              if (conv.code === 0 && existsSync(jpgPath)) {
                out.push({ kind: 'image', localPath: jpgPath, mime: 'image/jpeg', bytes: statSync(jpgPath).size, label: `img_${idx1}` })
                continue
              }
            } finally {
              try {
                unlinkSync(rawPath)
              } catch {
                /* ignore */
              }
            }
          }
          const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
          const localPath = join(dir, `${prefix}_img_${idx1}.${ext}`)
          writeFileSync(localPath, fetched.data)
          out.push({ kind: 'image', localPath, mime, bytes: fetched.data.length, label: `img_${idx1}` })
        }
        if (!out.length) {
          throw new Error(`该图集共 ${imageRefs.length} 项，请求的序号 ${imageIndices.join(',')} 超出范围或下载失败`)
        }
        return out
      }

      throw new Error('请指定 sendVideo=true 或有效的 imageIndices')
    },

    async getWork({ workId }): Promise<WorkMeta> {
      const qs = new URLSearchParams({ role: opts.role, workId })
      const r = await requestJson<{ work?: WorkMeta }>(`/work?${qs}`)
      return r.work ?? { workId }
    },

    async getUserProfile({ secUid, userUrl, query }): Promise<UserProfile> {
      const qs = new URLSearchParams({ role: opts.role })
      if (secUid) qs.set('secUid', secUid)
      if (userUrl) qs.set('userUrl', userUrl)
      if (query) qs.set('query', query)
      const r = await requestJson<{ profile?: UserProfile }>(`/user?${qs}`)
      if (!r.profile) throw new Error('未获取到用户主页信息')
      return r.profile
    },

    async listUserWorks({ uid, secUid, userUrl, query, cursor, limit = 20 } = {}): Promise<WorkMeta[]> {
      const qs = new URLSearchParams({ role: opts.role, limit: String(limit) })
      if (uid) qs.set('uid', uid)
      if (secUid) qs.set('secUid', secUid)
      if (userUrl) qs.set('userUrl', userUrl)
      if (query) qs.set('query', query)
      if (cursor) qs.set('cursor', cursor)
      const r = await requestJson<{ items?: WorkMeta[] }>(`/works?${qs}`)
      return r.items ?? []
    },

    async listSelfLikes({ limit = 18, cursor, keyword } = {}): Promise<{
      items: WorkMeta[]
      hasMore: boolean
      nextCursor?: string
      scanned?: number
    }> {
      const qs = new URLSearchParams({ role: opts.role, limit: String(limit) })
      if (cursor) qs.set('cursor', cursor)
      if (keyword) qs.set('keyword', keyword)
      const r = await requestJson<{ items?: WorkMeta[]; hasMore?: boolean; nextCursor?: string; scanned?: number }>(
        `/likes?${qs}`,
      )
      return {
        items: r.items ?? [],
        hasMore: r.hasMore === true,
        nextCursor: r.nextCursor,
        scanned: r.scanned,
      }
    },

    async fetchMedia({ workId }): Promise<MediaRef[]> {
      const qs = new URLSearchParams({ role: opts.role, workId })
      const r = await requestJson<{ media?: MediaRef[] }>(`/work?${qs}`)
      return r.media ?? []
    },

    async fetchAttachmentBytes({ url, skey }) {
      try {
        const qs = new URLSearchParams({ role: opts.role, url })
        if (skey) qs.set('skey', skey)
        const r = await requestJson<{
          ok?: boolean
          data?: string
          mediaType?: string
          encrypted?: boolean
          error?: string
        }>(`/media/fetch?${qs}`)
        if (r.ok && r.data) {
          return { ok: true, data: Buffer.from(r.data, 'base64'), mediaType: r.mediaType || 'application/octet-stream' }
        }
        return { ok: false, encrypted: r.encrypted === true, reason: r.error || 'fetch_failed' }
      } catch (e) {
        return { ok: false, reason: String((e as Error)?.message ?? e) }
      }
    },

    async extractFrames({ workId, seconds, imageIndices, inspectEmbeddedVideo, fps, maxEdge }): Promise<Frame[]> {
      const qs = new URLSearchParams({ role: opts.role, workId })
      const detail = await requestJson<{
        work?: WorkMeta & { isImageAlbum?: boolean; imageCount?: number }
        media?: MediaRef[]
      }>(`/work?${qs}`)
      const work = detail.work ?? { workId }
      const media = detail.media ?? []
      const dir = opts.framesDir ?? join(tmpdir(), 'dybot-spider-frames')
      mkdirSync(dir, { recursive: true })
      const safeWork = workId.replace(/[^a-zA-Z0-9_-]/g, '') || 'work'
      const prefix = `${safeWork}_${randomUUID().slice(0, 8)}`

      const videoRef = media.find((m) => m.kind === 'video' && m.url)
      const imageRefs = media.filter((m) => m.kind === 'image' && m.url)

      // 情况 A：图文 / 混排合集作品（无顶层视频流）
      if (!videoRef && imageRefs.length) {
        const totalItems = Math.max(imageRefs.length, work.imageCount ?? 0)
        const classifyItem = (ref: MediaRef): 'image' | 'live_photo' | 'video_clip' => {
          if (ref.itemKind === 'video_clip' || ref.itemKind === 'live_photo' || ref.itemKind === 'image') {
            return ref.itemKind
          }
          if (ref.liveVideoUrl) {
            return (ref.durationSeconds ?? 0) >= 6 ? 'video_clip' : 'live_photo'
          }
          return 'image'
        }

        const downloadCoverFrame = async (zeroIdx: number, labelNum: number): Promise<Frame | null> => {
          const ref = imageRefs[zeroIdx]
          const url = ref?.url
          if (!url || !channel.fetchAttachmentBytes) return null
          const fetched = await channel.fetchAttachmentBytes({ url })
          if (!fetched.ok) return null
          const itemKind = classifyItem(ref)
          const mime = fetched.mediaType || 'image/jpeg'
          if ((mime === 'image/webp' || mime === 'image/gif') && opts.frameRunner) {
            const rawPath = join(dir, `${prefix}_raw_${labelNum}.${mime === 'image/gif' ? 'gif' : 'webp'}`)
            const jpgPath = join(dir, `${prefix}_img_${labelNum}.jpg`)
            try {
              writeFileSync(rawPath, fetched.data)
              const conv = await opts.frameRunner([
                '-hide_banner',
                '-loglevel',
                'error',
                '-i',
                rawPath,
                '-frames:v',
                '1',
                '-vf',
                `scale='min(${maxEdge ?? 1024},iw)':-2`,
                '-q:v',
                '3',
                '-y',
                jpgPath,
              ])
              if (conv.code === 0 && existsSync(jpgPath)) {
                return {
                  seconds: imageIndices?.length ? labelNum : zeroIdx,
                  localPath: jpgPath,
                  bytes: statSync(jpgPath).size,
                  itemIndex: labelNum,
                  itemKind,
                  totalItems,
                  durationSeconds: ref.durationSeconds,
                }
              }
            } finally {
              try {
                unlinkSync(rawPath)
              } catch {
                /* ignore */
              }
            }
          }
          const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
          const localPath = join(dir, `${prefix}_img_${labelNum}.${ext}`)
          writeFileSync(localPath, fetched.data)
          return {
            seconds: imageIndices?.length ? labelNum : zeroIdx,
            localPath,
            bytes: fetched.data.length,
            itemIndex: labelNum,
            itemKind,
            totalItems,
            durationSeconds: ref.durationSeconds,
          }
        }

        const extractEmbeddedVideoFrames = async (
          zeroIdx: number,
          labelNum: number,
          frameCount: number,
        ): Promise<Frame[]> => {
          const ref = imageRefs[zeroIdx]
          const itemKind = classifyItem(ref)
          if (!ref?.liveVideoUrl || !opts.frameRunner) return []
          const maxBytes = 25 * 1024 * 1024
          const streamQs = new URLSearchParams({ role: opts.role, url: ref.liveVideoUrl })
          const controller = new AbortController()
          const dlTimer = setTimeout(() => controller.abort(), Math.min(Math.max(timeoutMs, 20_000), 35_000))
          let videoBytes: Buffer
          try {
            const res = await fetchFn(`${baseUrl}/media/stream?${streamQs}`, { signal: controller.signal })
            if (!res.ok) return []
            videoBytes = Buffer.from(await res.arrayBuffer())
          } catch {
            return []
          } finally {
            clearTimeout(dlTimer)
          }
          if (!videoBytes.length || videoBytes.length > maxBytes) return []

          const clipPrefix = `${prefix}_item${labelNum}`
          const tmpVideo = join(dir, `${clipPrefix}.mp4`)
          let stashed = false
          try {
            writeFileSync(tmpVideo, videoBytes)
            const dur = ref.durationSeconds && ref.durationSeconds > 1 ? ref.durationSeconds : 10
            const count = Math.max(1, Math.min(3, frameCount))
            const times =
              seconds?.length && imageIndices?.length === 1
                ? seconds.slice(0, 3)
                : count === 1
                  ? [Number((dur * 0.35).toFixed(1))]
                  : count === 2
                    ? [Number((dur * 0.22).toFixed(1)), Number((dur * 0.72).toFixed(1))]
                    : [
                        Number((dur * 0.15).toFixed(1)),
                        Number((dur * 0.5).toFixed(1)),
                        Number((dur * 0.82).toFixed(1)),
                      ]
            const res = await extractFramesAt(opts.frameRunner, {
              source: tmpVideo,
              times,
              dir,
              maxEdge: maxEdge ?? 1024,
              namePrefix: clipPrefix,
            })
            const extracted = res.frames
              .filter((f) => existsSync(f.path))
              .map(
                (f): Frame => ({
                  seconds: f.seconds,
                  localPath: f.path,
                  bytes: statSync(f.path).size,
                  itemIndex: labelNum,
                  itemKind,
                  totalItems,
                  durationSeconds: ref.durationSeconds,
                  fromEmbeddedVideo: true,
                }),
              )
            if (extracted.length) {
              stashRecentVideo(`${workId}:item:${labelNum}`, tmpVideo)
              stashed = true
            }
            return extracted
          } catch {
            return []
          } finally {
            if (!stashed) {
              try {
                unlinkSync(tmpVideo)
              } catch {
                /* ignore */
              }
            }
          }
        }

        const picked: Array<{ zeroIdx: number; labelNum: number }> = []
        if (imageIndices?.length) {
          const seen = new Set<number>()
          for (const rawIdx of imageIndices) {
            const idx1 = Math.trunc(Number(rawIdx))
            if (!Number.isFinite(idx1) || idx1 < 1 || idx1 > imageRefs.length) continue
            if (seen.has(idx1)) continue
            seen.add(idx1)
            picked.push({ zeroIdx: idx1 - 1, labelNum: idx1 })
          }
          if (!picked.length) {
            throw new Error(`该图集共 ${imageRefs.length} 张图，请求的序号 ${imageIndices.join(',')} 超出范围`)
          }
          const out: Frame[] = []
          const framesPerClip = picked.length === 1 ? 3 : 2
          for (const { zeroIdx, labelNum } of picked) {
            const ref = imageRefs[zeroIdx]
            const wantClip = Boolean(inspectEmbeddedVideo && ref?.liveVideoUrl && opts.frameRunner)
            if (wantClip) {
              const clipFrames = await extractEmbeddedVideoFrames(zeroIdx, labelNum, framesPerClip)
              if (clipFrames.length) {
                out.push(...clipFrames)
                continue
              }
            }
            const cover = await downloadCoverFrame(zeroIdx, labelNum)
            if (cover) out.push(cover)
          }
          if (!out.length) throw new Error('图集作品图片下载失败')
          return out
        }

        // 未指定 imageIndices：首尾均匀抽样 + 若含内嵌视频片段（video_clip）至少对 1~2 段抽真视频帧
        const targetSlots = Math.min(seconds?.length || 4, 6, imageRefs.length)
        if (imageRefs.length <= targetSlots) {
          for (let i = 0; i < imageRefs.length; i += 1) picked.push({ zeroIdx: i, labelNum: i + 1 })
        } else {
          const seen = new Set<number>()
          for (let k = 0; k < targetSlots; k += 1) {
            const zeroIdx = Math.round((k * (imageRefs.length - 1)) / (targetSlots - 1))
            if (!seen.has(zeroIdx)) {
              seen.add(zeroIdx)
              picked.push({ zeroIdx, labelNum: zeroIdx + 1 })
            }
          }
        }

        // 从整个合集中挑出最多 2 段代表性内嵌视频（优先首段与中后段），确保「全是视频的图文」不会只看封面
        const videoClipIndices: number[] = []
        if (opts.frameRunner) {
          for (let i = 0; i < imageRefs.length; i += 1) {
            if (classifyItem(imageRefs[i]) === 'video_clip' && imageRefs[i].liveVideoUrl) {
              videoClipIndices.push(i)
            }
          }
        }
        const selectedVideoZero = new Set<number>()
        if (videoClipIndices.length === 1) {
          selectedVideoZero.add(videoClipIndices[0])
        } else if (videoClipIndices.length >= 2) {
          // 优先复用已在均匀抽样位里的 video_clip，不足 2 段则补首段与中段
          const inPicked = picked.map((p) => p.zeroIdx).filter((z) => videoClipIndices.includes(z))
          if (inPicked.length >= 2) {
            selectedVideoZero.add(inPicked[0])
            selectedVideoZero.add(inPicked[Math.floor(inPicked.length / 2)])
          } else if (inPicked.length === 1) {
            selectedVideoZero.add(inPicked[0])
            const other =
              videoClipIndices.find((z) => z !== inPicked[0] && z >= Math.floor(imageRefs.length / 3)) ??
              videoClipIndices.find((z) => z !== inPicked[0])
            if (other !== undefined) selectedVideoZero.add(other)
          } else {
            selectedVideoZero.add(videoClipIndices[0])
            selectedVideoZero.add(videoClipIndices[Math.floor(videoClipIndices.length / 2)])
          }
        }

        // 合并均匀位与被选中的内嵌视频位（按合集先后顺序），并保证总帧数 <= 6
        const slotMap = new Map<number, { zeroIdx: number; labelNum: number; isDeepVideo: boolean }>()
        for (const z of selectedVideoZero) {
          slotMap.set(z, { zeroIdx: z, labelNum: z + 1, isDeepVideo: true })
        }
        const maxCoverSlots = Math.max(0, 6 - selectedVideoZero.size * 2)
        let coverAdded = 0
        for (const p of picked) {
          if (slotMap.has(p.zeroIdx)) continue
          if (coverAdded >= maxCoverSlots) continue
          slotMap.set(p.zeroIdx, { ...p, isDeepVideo: false })
          coverAdded += 1
        }
        const orderedSlots = [...slotMap.values()].sort((a, b) => a.zeroIdx - b.zeroIdx)

        const out: Frame[] = []
        for (const slot of orderedSlots) {
          if (slot.isDeepVideo) {
            const clipFrames = await extractEmbeddedVideoFrames(slot.zeroIdx, slot.labelNum, 2)
            if (clipFrames.length) {
              out.push(...clipFrames)
              continue
            }
          }
          const cover = await downloadCoverFrame(slot.zeroIdx, slot.labelNum)
          if (cover) out.push(cover)
        }
        if (!out.length) throw new Error('图集作品图片下载失败')
        return out
      }

      // 情况 B：视频作品（经 Spider /media/stream 安全拉取视频流 + ffmpeg 抽帧）
      if (!videoRef?.url) throw new Error('未获取到该作品的视频流或图集地址')
      const maxDur = opts.maxVideoDurationSeconds ?? 600
      if (work.durationSeconds && work.durationSeconds > maxDur) {
        throw new Error(`视频时长 ${work.durationSeconds}s 超过上限 ${maxDur}s，拒绝抽帧`)
      }
      if (!opts.frameRunner) throw new Error('未配置 ffmpeg 执行器，无法抽帧')

      const streamQs = new URLSearchParams({ role: opts.role, url: videoRef.url })
      const controller = new AbortController()
      const dlTimer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 45_000))
      let videoBytes: Buffer
      try {
        const res = await fetchFn(`${baseUrl}/media/stream?${streamQs}`, { signal: controller.signal })
        if (!res.ok) throw new Error(`视频流下载失败（HTTP ${res.status}）`)
        videoBytes = Buffer.from(await res.arrayBuffer())
      } finally {
        clearTimeout(dlTimer)
      }
      if (!videoBytes.length) throw new Error('视频流为空')

      const tmpVideo = join(dir, `${prefix}_src.mp4`)
      let stashed = false
      try {
        writeFileSync(tmpVideo, videoBytes)
        if (seconds?.length) {
          const res = await extractFramesAt(opts.frameRunner, {
            source: tmpVideo,
            times: seconds,
            dir,
            maxEdge: maxEdge ?? 1024,
            namePrefix: prefix,
          })
          return res.frames
            .filter((f) => existsSync(f.path))
            .map((f) => ({ seconds: f.seconds, localPath: f.path, bytes: statSync(f.path).size }))
        }
        const duration = work.durationSeconds && work.durationSeconds > 0 ? work.durationSeconds : 15
        const targetCount = Math.min(6, Math.max(3, Math.round(duration / 6)))
        const pattern = join(dir, `${prefix}_%04d.jpg`)
        const plan = planExtraction({
          input: tmpVideo,
          outputPattern: pattern,
          durationSeconds: duration,
          fps: fps ?? 1,
          count: targetCount,
          maxEdge: maxEdge ?? 1024,
        })
        const res = await runExtractFrames(opts.frameRunner, plan, pattern)
        if (res.code !== 0) throw new Error(`ffmpeg 抽帧失败（code=${res.code}）${res.stderr ? `: ${res.stderr.slice(0, 160)}` : ''}`)
        stashRecentVideo(workId, tmpVideo)
        stashed = true
        return res.frames
          .filter((f) => existsSync(f.path))
          .map((f) => ({ seconds: f.seconds, localPath: f.path, bytes: statSync(f.path).size }))
      } finally {
        if (!stashed) {
          try {
            unlinkSync(tmpVideo)
          } catch {
            /* ignore */
          }
        }
      }
    },

    async extractAudioFile({ workId, imageIndex, outputPath, maxSeconds = 120 }): Promise<
      { ok: true; audioPath: string } | { ok: false; reason: string }
    > {
      if (!opts.frameRunner) return { ok: false, reason: '未配置 ffmpeg 执行器' }
      const dir = opts.framesDir ?? join(tmpdir(), 'dybot-spider-frames')
      mkdirSync(dir, { recursive: true })
      let localMp4: string | undefined
      let shouldDeleteMp4 = false

      const itemIdx =
        typeof imageIndex === 'number' && Number.isFinite(imageIndex) && imageIndex >= 1
          ? Math.trunc(imageIndex)
          : undefined
      const cacheKey = itemIdx ? `${workId}:item:${itemIdx}` : workId

      const cached = recentVideos.get(cacheKey)
      if (cached && existsSync(cached.path)) {
        localMp4 = cached.path
        // 复用抽帧刚落盘的 mp4，用完立即删除释放磁盘
        clearRecentVideo(cacheKey, false)
        shouldDeleteMp4 = true
      } else {
        const qs = new URLSearchParams({ role: opts.role, workId })
        const detail = await requestJson<{
          work?: WorkMeta & { isImageAlbum?: boolean }
          media?: MediaRef[]
        }>(`/work?${qs}`)
        const work = detail.work ?? { workId }
        const media = detail.media ?? []
        let targetVideoUrl: string | undefined
        let targetDuration: number | undefined
        if (itemIdx) {
          const imageRefs = media.filter((m) => m.kind === 'image' && m.url)
          if (itemIdx > imageRefs.length) {
            return { ok: false, reason: `该合集共 ${imageRefs.length} 项，序号 ${itemIdx} 超出范围` }
          }
          const target = imageRefs[itemIdx - 1]
          if (!target?.liveVideoUrl) {
            return { ok: false, reason: `合集第 ${itemIdx} 项为静态图，无语音轨道` }
          }
          targetVideoUrl = target.liveVideoUrl
          targetDuration = target.durationSeconds
        } else {
          const videoRef = media.find((m) => m.kind === 'video' && m.url)
          if (work.isImageAlbum && !videoRef) {
            return { ok: false, reason: '图集作品无顶层口播视频流（可指定 imageIndex 提取单段内嵌视频音轨）' }
          }
          targetVideoUrl = videoRef?.url
          targetDuration = work.durationSeconds
        }
        if (!targetVideoUrl) return { ok: false, reason: '未获取到作品视频流地址' }
        const maxDur = opts.maxVideoDurationSeconds ?? 600
        if (targetDuration && targetDuration > maxDur) {
          return { ok: false, reason: `视频时长 ${targetDuration}s 超过上限` }
        }
        const streamQs = new URLSearchParams({ role: opts.role, url: targetVideoUrl })
        const controller = new AbortController()
        const dlTimer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 45_000))
        let videoBytes: Buffer
        try {
          const res = await fetchFn(`${baseUrl}/media/stream?${streamQs}`, { signal: controller.signal })
          if (!res.ok) return { ok: false, reason: `视频流下载失败（HTTP ${res.status}）` }
          videoBytes = Buffer.from(await res.arrayBuffer())
        } finally {
          clearTimeout(dlTimer)
        }
        if (!videoBytes.length) return { ok: false, reason: '视频流为空' }
        const safeWork = workId.replace(/[^a-zA-Z0-9_-]/g, '') || 'work'
        localMp4 = join(dir, `${safeWork}_${randomUUID().slice(0, 8)}_aud.mp4`)
        writeFileSync(localMp4, videoBytes)
        shouldDeleteMp4 = true
      }

      try {
        const plan = planAudioExtraction({ source: localMp4, output: outputPath, maxSeconds })
        const res = await opts.frameRunner(plan.args)
        if (res.code !== 0 || !existsSync(outputPath)) {
          return { ok: false, reason: `ffmpeg 抽音轨失败（code=${res.code}）：${(res.stderr ?? '').slice(0, 160)}` }
        }
        return { ok: true, audioPath: outputPath }
      } finally {
        if (shouldDeleteMp4 && localMp4) {
          try {
            unlinkSync(localMp4)
          } catch {
            /* ignore */
          }
        }
      }
    },

    async listConversations({ limit = 30 } = {}): Promise<ConversationRow[]> {
      const qs = new URLSearchParams({ role: opts.role, limit: String(limit) })
      const r = await requestJson<{ items?: ConversationRow[] }>(`/conversations?${qs}`)
      return r.items ?? []
    },

    async readMessages({ conversationId, limit = 20 }): Promise<ChatMessage[]> {
      const qs = new URLSearchParams({ role: opts.role, conversationId, limit: String(limit) })
      const r = await requestJson<{ items?: ChatMessage[] }>(`/conversations/messages?${qs}`)
      return r.items ?? []
    },

    async listNotifications({ limit = 20 } = {}): Promise<NotificationRow[]> {
      const qs = new URLSearchParams({ role: opts.role, limit: String(limit) })
      const r = await requestJson<{ items?: NotificationRow[] }>(`/notices?${qs}`)
      return r.items ?? []
    },

    async listMutualFriends({ refresh = false } = {}): Promise<string[]> {
      const ts = now()
      if (!refresh && friendsCache && ts - friendsCache.at < FRIENDS_TTL_MS) {
        return friendsCache.uids
      }
      try {
        const qs = new URLSearchParams({ role: opts.role })
        if (refresh) qs.set('refresh', '1')
        const r = await requestJson<{ uids?: string[] }>(`/friends?${qs}`)
        const uids = Array.isArray(r.uids) ? r.uids.map((x) => String(x).trim()).filter(Boolean) : []
        friendsCache = { at: now(), uids }
        return uids
      } catch {
        return friendsCache?.uids ?? []
      }
    },

    async openConversation(): Promise<void> {
      // 纯协议接口无需切换浏览器标签
    },

    async send(out: Outbound, operationId: string): Promise<SendReceipt> {
      if (opts.role === 'owner') throw new OwnerReadOnlyError()
      const isIm = out.target.kind === 'dm' || out.target.kind === 'group'
      const fallback = isIm ? opts.imFallbackSender : undefined

      const tryFallback = async (origCode: string): Promise<SendReceipt> => {
        if (!fallback) return { status: 'failed', code: origCode, at: now() }
        const fbReceipt = await fallback.send(out, operationId)
        if (fbReceipt.status === 'confirmed' || fbReceipt.status === 'uncertain') {
          return fbReceipt
        }
        // 浏览器容器未启动/不可达时，保留原始 spider 失败码（如 E_IM_RISK_8610），便于上层准确熔断与告警
        if (fbReceipt.code === 'E_BROWSER_UNREACHABLE' || fbReceipt.code === 'E_BROWSER_NO_PAGE') {
          return { status: 'failed', code: origCode, at: now() }
        }
        return fbReceipt
      }

      // 处于 8610 冷却期且浏览器兜底可用：直接走浏览器，避免继续用纯协议撞 8610 加重风控
      if (isIm && fallback && imRiskUntil > now()) {
        const fbReceipt = await fallback.send(out, operationId)
        if (fbReceipt.status === 'confirmed' || fbReceipt.status === 'uncertain') {
          return fbReceipt
        }
        if (fbReceipt.code !== 'E_BROWSER_UNREACHABLE' && fbReceipt.code !== 'E_BROWSER_NO_PAGE') {
          return fbReceipt
        }
        // 浏览器不可达则回退报告 8610（不重试）
        return { status: 'failed', code: 'E_IM_RISK_8610', at: now() }
      }

      try {
        const r = await requestJson<{ ok?: boolean; status?: SendReceipt['status']; messageId?: string; code?: string }>(
          '/send',
          {
            method: 'POST',
            body: JSON.stringify({
              role: opts.role,
              target: out.target,
              content: out.content,
              ...(out.media ? { media: out.media } : {}),
              operationId,
            }),
          },
          sendTimeoutMs,
        )
        if (r.ok === true || r.status === 'confirmed') {
          imRiskUntil = 0
          return { status: 'confirmed', messageId: r.messageId, at: now() }
        }
        const code = r.code ?? 'E_SPIDER_SEND_FAILED'
        if (isIm && code === 'E_IM_RISK_8610') {
          imRiskUntil = now() + imRiskCooldownMs
          return tryFallback(code)
        }
        if (isIm && code === 'E_CONVERSATION_CONTEXT_MISSING') {
          return tryFallback(code)
        }
        return {
          status: r.status ?? 'failed',
          code,
          at: now(),
        }
      } catch (e) {
        const err = e as Error & { cause?: { code?: string; message?: string }; code?: string }
        const causeCode = String(err?.cause?.code ?? err?.code ?? '')
        const msg = String(err?.message ?? e)
        if (e instanceof NotSupportedError) {
          const code = /E_IM_RISK_8610|status_code"?\s*:\s*8610/i.test(msg)
            ? 'E_IM_RISK_8610'
            : /challenge|captcha|verify|滑块/i.test(msg)
              ? 'E_CHALLENGE_REQUIRED'
              : /cookie|login|401|uifid/i.test(msg)
                ? 'E_COOKIE_EXPIRED'
                : /E_CONVERSATION_CONTEXT_MISSING/i.test(msg)
                  ? 'E_CONVERSATION_CONTEXT_MISSING'
                  : 'E_SPIDER_RISK'
          if (isIm && code === 'E_IM_RISK_8610') {
            imRiskUntil = now() + imRiskCooldownMs
            return tryFallback(code)
          }
          if (isIm && code === 'E_CONVERSATION_CONTEXT_MISSING') {
            return tryFallback(code)
          }
          return { status: 'failed', code, at: now() }
        }
        // 未建立连接（确定未发出）→ failed；超时或发送后断连（对端可能已送达）→ uncertain 严禁自动重发
        if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(causeCode) || /ECONNREFUSED|ENOTFOUND/i.test(msg)) {
          return { status: 'failed', code: 'E_SPIDER_UNREACHABLE', at: now() }
        }
        return { status: 'uncertain', code: 'E_SEND_TIMEOUT', at: now() }
      }
    },

    subscribe(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },

    push,
  }

  return {
    channel,
    stats: () => ({
      frames,
      dropped: 0,
      connections: connected ? 1 : 0,
      byChannel: { spider: frames },
    }),
    async close() {
      closed = true
      for (const workId of [...recentVideos.keys()]) clearRecentVideo(workId, true)
      if (sseTimer) {
        clearTimeout(sseTimer)
        sseTimer = undefined
      }
      sseAbort?.abort()
      await sseReader?.cancel().catch(() => {})
      handlers.clear()
    },
  }
}
