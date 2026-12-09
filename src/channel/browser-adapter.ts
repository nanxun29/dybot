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
  click?(x: number, y: number): Promise<void>
  pressEnter?(): Promise<void>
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
    async pressEnter() {
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' })
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    },
    async click(x, y) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await client.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
      }
      await client.send('Runtime.evaluate', {
        expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
        awaitPromise: true, returnByValue: true,
      })
    },
    async type(text) {
      // 用 CDP 原生输入，而不是 dispatchEvent 伪造事件（后者很多前端框架不认）
      await client.send('Input.insertText', { text })
      await client.send('Runtime.evaluate', { expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))', awaitPromise: true, returnByValue: true })
    },
    async navigate(url) {
      const current = await client.send<{ result?: { value?: string } }>('Runtime.evaluate', {
        expression: 'location.href', returnByValue: true,
      })
      if (current.result?.value === url) return
      await client.send('Page.enable')
      let timer: ReturnType<typeof setTimeout> | undefined
      let off = () => {}
      const loaded = new Promise<boolean>((resolve) => {
        off = client.on((event) => {
          if (event.method === 'Page.loadEventFired') resolve(true)
        })
        timer = setTimeout(() => resolve(false), 15_000)
      })
      try {
        const result = await client.send<{ errorText?: string }>('Page.navigate', { url })
        if (result.errorText) throw new NotSupportedError(`页面导航失败：${result.errorText}`)
        if (!await loaded) throw new NotSupportedError('页面加载超时')
      } finally {
        off()
        clearTimeout(timer)
      }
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
    if (!url.includes(workId)) {
      await page.navigate(`https://www.douyin.com/video/${workId}`)
      if (page.click) {
        // 兼容 /video/<id> 自动跳转 /note/<id> 以及评论区异步渲染
        for (let attempt = 0; attempt < 25; attempt++) {
          try {
            const cur = await page.currentUrl()
            if (cur.includes(workId)) {
              const ready = await call(`(() => JSON.stringify({ ok: true, ready: Boolean(document.querySelector('[data-e2e="comment-item"], #comment-input-container')) }))()`)
              if (ready.ready === true) break
            }
          } catch {
            // 重定向瞬间上下文切换，稍等继续
          }
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
    }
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
          // 目标评论必须当前可见（支持新版 React Fiber commentInfo.cid 与旧 data-comment-id），避免回错楼
          const snapshot = await call(SCRIPTS.findCommentByIdScript(target.commentId))
          if (snapshot.visible !== true) return { ok: false, reason: 'comment_not_visible' }
          return { ok: true, reason: 'ok' }
        }

        if (target.kind === 'dm') {
          await page.navigate('https://www.douyin.com/chat')
          const state = await call(SCRIPTS.findConversationScript(target.conversationId))
          if (state.hit !== true) return { ok: false, reason: 'conversation_not_found' }
          return { ok: true, reason: 'ok' }
        }

        if (target.kind === 'group') {
          await page.navigate('https://www.douyin.com/chat')
          const state = await call(SCRIPTS.findConversationScript(target.groupId))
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
      let res = await call(SCRIPTS.readChatRowsScript(limit))
      for (let attempt = 0; res.reason === 'conversations_loading' && attempt < 50; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        res = await call(SCRIPTS.readChatRowsScript(limit))
      }
      if (res.ok !== true) {
        throw new NotSupportedError(`读取会话列表失败：${String(res.reason ?? 'unknown')}`)
      }
      return ((res.items as Array<Record<string, unknown>> | undefined) ?? [])
        .map((it) => ({
          conversationId: String(it.conversationId ?? ''),
          name: it.name ? String(it.name) : undefined,
          isGroup: it.isGroup === true,
          ...(it.lastMessageId ? { lastMessageId: String(it.lastMessageId) } : {}),
          ...(it.lastSenderId ? { lastSenderId: String(it.lastSenderId) } : {}),
        }))
        // 页面没给出稳定 ID 的会话直接丢弃：用昵称当 ID 会造成"给错人发消息"
        .filter((c) => c.conversationId.length > 0)
    },

    async openConversation(conversationId: string): Promise<void> {
      await page.navigate('https://www.douyin.com/chat')
      const res = await call(SCRIPTS.openConversationScript(conversationId))
      if (res.ok !== true) throw new NotSupportedError(`切换会话失败：${String(res.reason ?? 'unknown')}`)
      const point = res.clickPoint as { x?: number; y?: number } | undefined
      if (point) {
        if (!page.click || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
          throw new NotSupportedError('会话需要真实鼠标输入，但页面操作器不可用')
        }
        await page.click(point.x!, point.y!)
      }
      // 切完再核一次，防止点错行
      let cur = await call(SCRIPTS.readCurrentChatScript())
      if (point && cur.conversationId !== conversationId) {
        // 当前站点行处理器绑定 onMouseDown；虚拟显示器下原生点击未触发时走同一 DOM 事件。
        await call(SCRIPTS.openConversationScript(conversationId, true))
      }
      for (let attempt = 0; point && cur.conversationId !== conversationId && attempt < 25; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        cur = await call(SCRIPTS.readCurrentChatScript())
      }
      if (cur.conversationId !== conversationId) {
        throw new NotSupportedError(`切换后会话不一致：want=${conversationId} got=${String(cur.conversationId)}`)
      }
    },

    async readMessages({ conversationId, limit = 30 }): Promise<ChatMessage[]> {
      await this.openConversation(conversationId)
      let res = await call(SCRIPTS.readMessagesScript(limit))
      // React 先切换当前会话，再异步挂载消息气泡；空结果短暂重试。
      for (let attempt = 0; page.click && res.ok === true && res.count === 0 && attempt < 10; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        res = await call(SCRIPTS.readMessagesScript(limit))
      }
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
          repliedAuthorIds:
            Array.isArray(it.repliedAuthorIds) && it.repliedAuthorIds.length ? (it.repliedAuthorIds as string[]) : undefined,
          mentionIds: Array.isArray(it.mentionIds) && it.mentionIds.length ? (it.mentionIds as string[]) : undefined,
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

    async listUserWorks({ secUid, limit = 20 } = {}): Promise<WorkMeta[]> {
      if (apiAllowed) {
        try {
          const targetSecUid = secUid || (await api.selfProfile()).secUid
          if (targetSecUid) {
            const posts = await api.userPosts({ secUid: targetSecUid, count: limit })
            if (posts.length) {
              return posts.map((d) => ({
                workId: d.awemeId,
                title: d.desc || undefined,
                authorId: d.authorUid || undefined,
                authorName: d.authorName,
                durationSeconds: d.durationMs ? Math.round(d.durationMs / 1000) : undefined,
                isImages: d.isImages,
              }))
            }
          }
        } catch {
          // 降级到页面 DOM 读取
        }
      }
      const targetUrl = secUid
        ? `https://www.douyin.com/user/${encodeURIComponent(secUid)}`
        : 'https://www.douyin.com/user/self'
      await page.navigate(targetUrl)
      let res = await call(SCRIPTS.readUserWorksScript(limit))
      for (let attempt = 0; res.reason === 'works_loading' && attempt < 40; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        res = await call(SCRIPTS.readUserWorksScript(limit))
      }
      if (res.ok !== true) return []
      return ((res.items as Array<Record<string, unknown>> | undefined) ?? [])
        .map((it) => ({
          workId: String(it.workId ?? ''),
          title: it.title ? String(it.title) : undefined,
          isImages: it.isImages === true,
        }))
        .filter((w) => w.workId.length > 0)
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

      // 真实浏览器下的评论定向回复：优先用真实鼠标点击展开抽屉、点击精确 cid 的「回复」、聚焦输入、点击提交，并实时识别二级验证弹窗
      if (out.target.kind === 'comment' && page.pressEnter) {
        const useNativeClick = typeof page.click === 'function'
        const panel = await call(SCRIPTS.ensureCommentPanelOpenScript(!useNativeClick))
        if (panel.alreadyOpen === false) {
          const iconPt = panel.clickPoint as { x?: number; y?: number } | undefined
          if (useNativeClick && iconPt && Number.isFinite(iconPt.x) && Number.isFinite(iconPt.y)) {
            await page.click!(iconPt.x!, iconPt.y!)
          }
          await new Promise((resolve) => setTimeout(resolve, 600))
        }
        const prep = await call(SCRIPTS.prepareCommentReplyScript(out.target.commentId, !useNativeClick))
        if (prep.ok !== true) {
          return { status: 'failed', code: `E_${String(prep.reason ?? 'REPLY_PREPARE_FAILED').toUpperCase()}`, at: now() }
        }
        const pt = prep.clickPoint as { x?: number; y?: number } | undefined
        if (useNativeClick && pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          await page.click!(pt.x!, pt.y!)
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        let focus = await call(SCRIPTS.focusCommentReplyInputScript())
        for (let attempt = 0; focus.ok !== true && attempt < 12; attempt++) {
          if (attempt === 3 && useNativeClick && pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
            await page.click!(pt.x!, pt.y!)
          }
          await new Promise((resolve) => setTimeout(resolve, 200))
          focus = await call(SCRIPTS.focusCommentReplyInputScript())
        }
        if (focus.ok !== true) {
          return { status: 'failed', code: `E_${String(focus.reason ?? 'INPUT_NOT_FOUND').toUpperCase()}`, at: now() }
        }
        const boxPt = focus.clickPoint as { x?: number; y?: number } | null | undefined
        if (useNativeClick && boxPt && Number.isFinite(boxPt.x) && Number.isFinite(boxPt.y)) {
          await page.click!(boxPt.x!, boxPt.y!)
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
        await page.type(out.content)
        await new Promise((resolve) => setTimeout(resolve, 700))
        const submit = await call(SCRIPTS.submitCommentReplyScript(!useNativeClick))
        if (submit.ok !== true) {
          return { status: 'failed', code: `E_${String(submit.reason ?? 'SUBMIT_NOT_FOUND').toUpperCase()}`, at: now() }
        }
        const submitPt = submit.clickPoint as { x?: number; y?: number } | null | undefined
        if (useNativeClick) {
          if (submitPt && Number.isFinite(submitPt.x) && Number.isFinite(submitPt.y)) {
            await page.click!(submitPt.x!, submitPt.y!)
          } else {
            await call(SCRIPTS.submitCommentReplyScript(true))
          }
        }
        const prevCids = Array.isArray(prep.previousCids) ? (prep.previousCids as string[]) : []
        const uid = String(prep.uid ?? '')
        for (let attempt = 0; attempt < 25; attempt++) {
          const verified = await call(SCRIPTS.verifyCommentSentScript(out.content, prevCids, uid))
          if (verified.verified === true) {
            return { status: 'confirmed', messageId: String(verified.commentId), at: now() }
          }
          if (attempt >= 2) {
            const challenge = await call(SCRIPTS.detectChallengeScript())
            if (challenge.blocked === true) {
              return { status: 'failed', code: 'E_CHALLENGE_REQUIRED', at: now() }
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
        return { status: 'uncertain', code: 'E_VERIFY_FAILED', at: now() }
      }

      if (kind === 'chat' && page.pressEnter) {
        for (let attempt = 0; attempt < 25; attempt++) {
          const ready = await call(SCRIPTS.prepareChatSendScript())
          if (ready.ok === true) break
          if (attempt === 24) return { status: 'failed', code: 'E_CHAT_NOT_READY', at: now() }
          await new Promise(resolve => setTimeout(resolve, 200))
        }
      }
      const focus = await call(SCRIPTS.focusInputScript(kind))
      if (focus.ok !== true) {
        return { status: 'failed', code: `E_${String(focus.reason ?? 'INPUT_NOT_FOUND').toUpperCase()}`, at: now() }
      }

      if (kind === 'chat' && page.pressEnter) {
        const expectedId = out.target.kind === 'dm' ? out.target.conversationId : out.target.kind === 'group' ? out.target.groupId : ''
        const before = await call(SCRIPTS.prepareChatSendScript())
        if (before.ok !== true || before.conversationId !== expectedId || !before.uid) {
          return { status: 'failed', code: 'E_CHAT_NOT_READY', at: now() }
        }
        await page.type(out.content)
        const current = await call(SCRIPTS.readCurrentChatScript())
        if (current.conversationId !== expectedId || current.renderedConversationId !== expectedId) return { status: 'failed', code: 'E_TARGET_CHANGED', at: now() }
        // Enter 只触发一次。后续只查询新消息，不因回执超时重发。
        const submit = await call(SCRIPTS.submitChatScript())
        if (submit.ok !== true) {
          if (submit.reason !== 'submit_not_found') return { status: 'failed', code: 'E_SUBMIT_FAILED', at: now() }
          await page.pressEnter()
        }
        for (let attempt = 0; attempt < 30; attempt++) {
          const verified = await call(SCRIPTS.verifyChatSendScript(out.content, before.ids as string[], String(before.uid), expectedId))
          if (verified.verified === true) return { status: 'confirmed', messageId: String(verified.messageId), at: now() }
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
        return { status: 'uncertain', code: 'E_VERIFY_FAILED', at: now() }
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

  // 一个账号一个页面：发送与感知器的完整页面操作共用队列。
  // 方法内部 this 指向原对象，嵌套调用不会再次排队而死锁。
  let tail: Promise<unknown> = Promise.resolve()
  return new Proxy(channel, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (typeof value !== 'function' || key === 'subscribe' || key === 'push') return value
      return (...args: unknown[]) => {
        const task = tail.then(() => value.apply(target, args))
        tail = task.catch(() => undefined)
        return task
      }
    },
  })
}
