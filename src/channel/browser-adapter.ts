import type { AccountRole, ChannelEvent, MediaRef, Outbound, SendReceipt } from '../types.ts'
import type {
  ChannelStatus,
  ChatMessage,
  CommentNode,
  CommentPage,
  ConversationRow,
  DouyinChannel,
  Frame,
  NotificationRow,
  WorkMeta,
} from './contract.ts'
import { NotSupportedError, OwnerReadOnlyError } from './contract.ts'
import type { CdpClient } from './cdp/client.ts'
import { SCRIPTS } from './dom/scripts.ts'
import { extractFrames, extractFramesAt, planExtraction, type Runner } from '../media/frames.ts'
import { createDouyinApi, DouyinApiError, type CommentDto, type DouyinApi } from './douyin-api.ts'

/** 页面操作的最小抽象：测试里可整体替换，不依赖真浏览器 */
export interface PageOps {
  eval(expr: string): Promise<unknown>
  type(text: string): Promise<void>
  navigate(url: string): Promise<void>
  currentUrl(): Promise<string>
}

export function createPageOps(client: CdpClient): PageOps {
  return {
    async eval(expr) {
      const res = (await client.send('Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } }
      if (res.exceptionDetails) throw new NotSupportedError(`页面脚本异常：${res.exceptionDetails.text ?? 'unknown'}`)
      const v = res.result?.value
      if (typeof v === 'string') {
        try {
          return JSON.parse(v)
        } catch {
          return v
        }
      }
      return v
    },
    async type(text) {
      // 用 CDP 原生输入，而不是 dispatchEvent 伪造事件（后者很多前端框架不认）
      await client.send('Input.insertText', { text })
    },
    async navigate(url) {
      await client.send('Page.navigate', { url })
    },
    async currentUrl() {
      const res = (await client.send('Runtime.evaluate', {
        expression: 'location.href',
        returnByValue: true,
      })) as { result?: { value?: string } }
      return res.result?.value ?? ''
    },
  }
}

export interface BrowserChannelOptions {
  role: AccountRole
  page: PageOps
  /** 是否允许使用非公开 web 接口（默认 false：§4 授权要求） */
  allowUnofficialApi?: boolean
  /** 由 WS 观察器提供的实时状态，用于 status() 不再硬编码 */
  observerState?: () => { frames: number; active: boolean }
  /** 默认由 page 自动构造；测试可注入假实现 */
  api?: DouyinApi
  pageLoadedAt?: number
  /** 抽帧执行器（真实环境传 spawn 版，测试传 stub） */
  frameRunner?: Runner
  framesDir?: string
  /** 视频时长上限（0 = 不限）；超限直接拒绝，避免拖死 ffmpeg */
  maxVideoDurationSeconds?: number
  now?: () => number
  cdpEndpoint?: string
}

export interface BrowserChannel extends DouyinChannel {
  /** 由 WS 观察器/轮询器投递原始事件 */
  push(event: ChannelEvent): void
  /** 打开作品页（工具会用到） */
  openWork(workId: string): Promise<void>
  /** 发送前校验目标身份 */
  verifyTarget(target: Outbound['target']): Promise<{ ok: boolean; reason: string }>
}

const toNode = (c: CommentDto): CommentNode => ({
  commentId: c.cid,
  authorId: c.uid,
  authorName: c.nickname,
  text: c.text,
  replyCount: c.replyTotal,
  mentionIds: c.mentionUids,
})

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}

export function createBrowserChannel(opts: BrowserChannelOptions): BrowserChannel {
  const { role, page } = opts
  // 接口优先、DOM 兜底：JSON 接口比抓 DOM 稳，但不是所有场景都可用
  const apiAllowed = opts.allowUnofficialApi === true
  const api: DouyinApi = opts.api ?? createDouyinApi(page, { pageLoadedAt: opts.pageLoadedAt })
  const readOnly = role === 'owner'
  const now = opts.now ?? (() => Date.now())
  const handlers = new Set<(e: ChannelEvent) => void>()
  let lastStatus: ChannelStatus['browser'] = 'unknown'

  const call = async (script: string): Promise<Record<string, unknown>> => asRecord(await page.eval(script))

  const ensureWorkOpen = async (workId?: string) => {
    if (!workId) return
    const url = await page.currentUrl()
    if (!url.includes(workId)) await page.navigate(`https://www.douyin.com/video/${workId}`)
  }

  const channel: BrowserChannel = {
    role,
    readOnly,

    async status(): Promise<ChannelStatus> {
      try {
        const s = await call(SCRIPTS.readLoginStateScript())
        const captcha = s.captcha === true
        const hasLogin = s.hasLoginButton === true
        lastStatus = captcha || hasLogin ? 'down' : 'up'
        const obs = opts.observerState?.()
        return {
          role,
          loggedIn: !captcha && !hasLogin,
          browser: lastStatus,
          transport: 'remote-cdp',
          // 只有观察器真的在跑并且收到过帧，才敢说被动监听可用
          passiveListening: Boolean(obs?.active),
          eventSource: obs?.active ? 'ws' : 'poll',
          note: captcha ? '页面出现验证码，需人工处理' : hasLogin ? '未登录或登录态失效' : obs?.active ? undefined : '被动监听未就绪，当前只能轮询',
        }
      } catch (e) {
        lastStatus = 'down'
        return {
          role,
          loggedIn: false,
          browser: 'down',
          transport: 'remote-cdp',
          passiveListening: false,
          eventSource: 'poll',
          note: (e as Error).message,
        }
      }
    },

    async openWork(workId: string): Promise<void> {
      await page.navigate(`https://www.douyin.com/video/${workId}`)
    },

    /**
     * 发送前校验目标：宁可拒发，也不把消息发到「当前恰好打开的窗口」。
     */
    async verifyTarget(target: Outbound['target']): Promise<{ ok: boolean; reason: string }> {
      try {
        if (target.kind === 'comment') {
          await ensureWorkOpen(target.workId)
          const url = await page.currentUrl()
          if (!url.includes(target.workId)) return { ok: false, reason: 'work_not_open' }
          // 目标评论必须当前可见，避免回错楼
          const snapshot = await call(`(() => {
            const id = ${JSON.stringify(target.commentId)};
            const el = document.querySelector('[data-comment-id="' + id + '"]');
            return JSON.stringify({ ok: true, visible: Boolean(el) });
          })()`)
          if (snapshot.visible !== true) return { ok: false, reason: 'comment_not_visible' }
          return { ok: true, reason: 'ok' }
        }

        if (target.kind === 'dm') {
          await page.navigate('https://www.douyin.com/chat')
          const state = await call(`(() => {
            const want = ${JSON.stringify(target.conversationId)};
            const rows = [...document.querySelectorAll('[data-e2e="conversation-item"]')];
            const hit = rows.find((n) => (n.getAttribute('data-conversation-id') || n.getAttribute('data-id')) === want);
            return JSON.stringify({ ok: true, hit: Boolean(hit), rows: rows.length });
          })()`)
          if (state.hit !== true) return { ok: false, reason: 'conversation_not_found' }
          return { ok: true, reason: 'ok' }
        }

        if (target.kind === 'group') {
          await page.navigate('https://www.douyin.com/chat')
          const state = await call(`(() => {
            const want = ${JSON.stringify(target.groupId)};
            const hit = [...document.querySelectorAll('[data-e2e="conversation-item"]')]
              .find((n) => (n.getAttribute('data-conversation-id') || n.getAttribute('data-id')) === want);
            return JSON.stringify({ ok: true, hit: Boolean(hit) });
          })()`)
          if (state.hit !== true) return { ok: false, reason: 'group_not_found' }
          return { ok: true, reason: 'ok' }
        }
        return { ok: false, reason: 'unknown_target' }
      } catch (e) {
        return { ok: false, reason: `verify_error:${(e as Error).message}` }
      }
    },

    async listConversations({ limit = 20 } = {}): Promise<ConversationRow[]> {
      await page.navigate('https://www.douyin.com/chat')
      const res = await call(SCRIPTS.readChatRowsScript(limit))
      if (res.ok !== true) {
        throw new NotSupportedError(`读取会话列表失败：${String(res.reason ?? 'unknown')}`)
      }
      return ((res.items as Array<Record<string, unknown>> | undefined) ?? [])
        .map((it) => ({
          conversationId: String(it.conversationId ?? ''),
          name: it.name ? String(it.name) : undefined,
          isGroup: it.isGroup === true,
        }))
        // 页面没给出稳定 ID 的会话直接丢弃：用昵称当 ID 会造成"给错人发消息"
        .filter((c) => c.conversationId.length > 0)
    },

    async openConversation(conversationId: string): Promise<void> {
      await page.navigate('https://www.douyin.com/chat')
      const res = await call(SCRIPTS.openConversationScript(conversationId))
      if (res.ok !== true) throw new NotSupportedError(`切换会话失败：${String(res.reason ?? 'unknown')}`)
      // 切完再核一次，防止点错行
      const cur = await call(SCRIPTS.readCurrentChatScript())
      if (cur.conversationId && cur.conversationId !== conversationId) {
        throw new NotSupportedError(`切换后会话不一致：want=${conversationId} got=${String(cur.conversationId)}`)
      }
    },

    async readMessages({ conversationId, limit = 30 }): Promise<ChatMessage[]> {
      await this.openConversation(conversationId)
      const res = await call(SCRIPTS.readMessagesScript(limit))
      if (res.ok !== true) throw new NotSupportedError(`读取消息失败：${String(res.reason ?? 'unknown')}`)
      return ((res.items as Array<Record<string, unknown>> | undefined) ?? []).map((it) => ({
        seq: it.seq ? String(it.seq) : undefined,
        at: it.at ? Date.parse(String(it.at)) || undefined : undefined,
        senderId: it.senderId ? String(it.senderId) : undefined,
        senderName: it.senderName ? String(it.senderName) : undefined,
        text: String(it.text ?? ''),
        mentionedUserIds: Array.isArray(it.mentionedUserIds) ? (it.mentionedUserIds as string[]) : undefined,
        quoteSeq: it.quoteSeq ? String(it.quoteSeq) : undefined,
        mediaKind: (it.mediaKind as ChatMessage['mediaKind']) || undefined,
      }))
    },

    async listNotifications({ limit = 20 } = {}): Promise<NotificationRow[]> {
      // 通知面板是「本账号视角」：Owner 与 Avatar 各自读自己的，不能互串
      await page.navigate('https://www.douyin.com/user/self?showTab=notice')
      const res = await call(SCRIPTS.readNotificationsScript(limit))
      if (res.ok !== true) throw new NotSupportedError(`读取通知失败：${String(res.reason ?? 'unknown')}`)
      return ((res.items as Array<Record<string, unknown>> | undefined) ?? []).map((it) => ({
        kind: (it.kind as NotificationRow['kind']) ?? 'mention',
        actorId: it.actorId ? String(it.actorId) : undefined,
        actorName: it.actorName ? String(it.actorName) : undefined,
        workId: it.workId ? String(it.workId) : undefined,
        commentId: it.commentId ? String(it.commentId) : undefined,
        text: it.text ? String(it.text) : undefined,
        hasLocator: it.hasLocator === true,
      }))
    },

    async listComments({ workId, limit = 20 }): Promise<CommentPage> {
      try {
        if (!apiAllowed) throw new Error('unofficial_api_disabled')
        const items = await api.commentList({ awemeId: workId, count: limit })
        return { workId, items: items.map(toNode), hasMore: items.length >= limit }
      } catch (apiError) {
        // 接口不可用（风控/改版/未登录）才退回 DOM，并把两边原因都带上
        await ensureWorkOpen(workId)
        const res = await call(SCRIPTS.readCommentsScript(limit))
        if (res.ok !== true) {
          throw new NotSupportedError(
            `读取评论失败：接口=${(apiError as Error).message}；DOM=${String(res.reason ?? 'unknown')}`,
          )
        }
        const items = (res.items as Array<Record<string, unknown>> | undefined) ?? []
        const nodes: CommentNode[] = items.map((it) => ({
          commentId: String(it.commentId ?? ''),
          authorId: String(it.authorId ?? ''),
          authorName: it.authorName ? String(it.authorName) : undefined,
          text: String(it.text ?? ''),
          replyCount: it.replyCountText ? Number(it.replyCountText) : undefined,
        }))
        return { workId, items: nodes, hasMore: nodes.length >= limit }
      }
    },

    async readThread({ workId, commentId }): Promise<CommentNode[]> {
      try {
        if (!apiAllowed) throw new Error('unofficial_api_disabled')
        const items = await api.commentReplies({ awemeId: workId, commentId, count: 50 })
        return items.map(toNode)
      } catch (apiError) {
        await ensureWorkOpen(workId)
        const res = await call(SCRIPTS.readThreadScript(commentId))
        if (res.ok !== true) {
          throw new NotSupportedError(
            `读取楼中楼失败：接口=${(apiError as Error).message}；DOM=${String(res.reason ?? 'unknown')}`,
          )
        }
        return ((res.items as Array<Record<string, unknown>> | undefined) ?? []).map((it) => ({
          commentId: String(it.commentId ?? ''),
          authorId: String(it.authorId ?? ''),
          text: String(it.text ?? ''),
        }))
      }
    },

    async getWork({ workId }): Promise<WorkMeta> {
      try {
        const d = await api.awemeDetail(workId)
        return {
          workId: d.awemeId || workId,
          title: d.desc || undefined,
          authorId: d.authorUid || undefined,
          authorName: d.authorName,
          durationSeconds: d.durationMs ? Math.round(d.durationMs / 1000) : undefined,
          isImages: d.isImages,
        }
      } catch (apiError) {
        await ensureWorkOpen(workId)
        const res = await call(SCRIPTS.readWorkMetaScript())
        if (res.ok !== true) {
          throw new NotSupportedError(`读取作品信息失败：接口=${(apiError as Error).message}`)
        }
        return {
          workId: String(res.workId || workId),
          title: res.title ? String(res.title) : undefined,
          authorName: res.author ? String(res.author) : undefined,
          durationSeconds: typeof res.durationSeconds === 'number' ? res.durationSeconds : undefined,
          isImages: res.isImages === true,
        }
      }
    },

    async fetchMedia({ workId }): Promise<MediaRef[]> {
      try {
        const d = await api.awemeDetail(workId)
        const refs: MediaRef[] = []
        if (d.videoUrl) {
          refs.push({ kind: 'video', url: d.videoUrl, durationSeconds: d.durationMs ? Math.round(d.durationMs / 1000) : undefined })
        }
        for (const img of d.images ?? []) refs.push({ kind: 'image', url: img })
        return refs
      } catch (apiError) {
        await ensureWorkOpen(workId)
        const res = await call(SCRIPTS.readVideoSrcScript())
        if (res.ok !== true) return [] // 图集/未登录：明确返回空，不伪造视频流
        const src = String(res.src ?? '')
        return src ? [{ kind: 'video', url: src }] : []
      }
    },

    async extractFrames({ workId, seconds, fps, maxEdge }): Promise<Frame[]> {
      if (!opts.frameRunner) throw new NotSupportedError('未配置 ffmpeg 执行器')
      const meta = await this.getWork({ workId })
      const media = await this.fetchMedia({ workId })
      const source = media[0]?.url
      if (!source) throw new NotSupportedError('作品没有可读的视频流（可能是图集或需要登录）')

      const duration = meta.durationSeconds ?? media[0]?.durationSeconds ?? 0
      if (!duration) throw new NotSupportedError('无法获取视频时长（ffprobe 未就绪）')
      const limit = opts.maxVideoDurationSeconds ?? 0
      if (limit > 0 && duration > limit) {
        throw new NotSupportedError(`视频时长 ${duration}s 超过上限 ${limit}s，拒绝抽帧`)
      }

      const dir = opts.framesDir ?? '/tmp/dsh-douyin-frames'
      const pattern = `${dir}/${workId}_%04d.jpg`
      if (seconds?.length) {
        // 指定时间点：逐点 seek，不是「按数量抽完再改时间戳」
        const { frames } = await extractFramesAt(opts.frameRunner, {
          source,
          times: seconds,
          dir,
          maxEdge,
          namePrefix: workId,
        })
        return frames.map((f) => ({ seconds: f.seconds, localPath: f.path, bytes: 0 }))
      }

      const plan = planExtraction({ input: source, outputPattern: pattern, durationSeconds: duration, fps, maxEdge })
      const { frames } = await extractFrames(opts.frameRunner, plan, pattern)
      return frames.map((f) => ({ seconds: f.seconds, localPath: f.path, bytes: 0 }))
    },

    async send(out: Outbound, operationId: string): Promise<SendReceipt> {
      if (readOnly) throw new OwnerReadOnlyError()

      // 写操作一律走浏览器 UI：非公开 publish 接口不接入发送链路（§4）
      const targetCheck = await this.verifyTarget(out.target)
      if (!targetCheck.ok) {
        return { status: 'failed', code: `E_TARGET_UNVERIFIED:${targetCheck.reason}`, at: now() }
      }

      const kind = out.target.kind === 'comment' ? 'comment' : 'chat'
      if (out.target.kind === 'comment') await ensureWorkOpen(out.target.workId)
      else await this.openConversation(out.target.kind === 'dm' ? out.target.conversationId : out.target.groupId)

      const focus = await call(SCRIPTS.focusInputScript(kind))
      if (focus.ok !== true) {
        return { status: 'failed', code: `E_${String(focus.reason ?? 'INPUT_NOT_FOUND').toUpperCase()}`, at: now() }
      }

      await page.type(out.content)
      let submit = await call(SCRIPTS.submitAndVerifyScript(kind, out.content))
      if (submit.ok !== true && submit.reason === 'submit_not_found') {
        // CSS 命中不了才按文本兜底；vía=text-match 一律不算 confirmed（下面 verified=false → uncertain）
        submit = await call(SCRIPTS.clickByTextScript(kind))
      }
      if (submit.ok !== true) {
        return { status: 'failed', code: `E_${String(submit.reason ?? 'SUBMIT_NOT_FOUND').toUpperCase()}`, at: now() }
      }

      // 回读到自己的文本才算确认；回读不到一律 uncertain，绝不自动重发
      const verified = submit.verified === true
      return {
        status: verified ? 'confirmed' : 'uncertain',
        code: verified ? undefined : 'E_VERIFY_FAILED',
        messageId: verified ? `${operationId}:${kind}` : undefined,
        at: now(),
      }
    },

    subscribe(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },

    push(event) {
      for (const h of handlers) h(event)
    },
  }

  return channel
}
