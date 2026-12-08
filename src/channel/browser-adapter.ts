import type { AccountRole, ChannelEvent, MediaRef, Outbound, SendReceipt } from '../types.ts'
import type { ChannelStatus, CommentNode, CommentPage, DouyinChannel, Frame, WorkMeta } from './contract.ts'
import { NotSupportedError, OwnerReadOnlyError } from './contract.ts'
import type { CdpClient } from './cdp/client.ts'
import { SCRIPTS } from './dom/scripts.ts'
import { extractFrames, planExtraction, type Runner } from '../media/frames.ts'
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
  /** 默认由 page 自动构造；测试可注入假实现 */
  api?: DouyinApi
  pageLoadedAt?: number
  /** 抽帧执行器（真实环境传 spawn 版，测试传 stub） */
  frameRunner?: Runner
  framesDir?: string
  now?: () => number
  cdpEndpoint?: string
}

export interface BrowserChannel extends DouyinChannel {
  /** 由 WS 观察器/轮询器投递原始事件 */
  push(event: ChannelEvent): void
  /** 打开作品页（工具会用到） */
  openWork(workId: string): Promise<void>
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
        return {
          role,
          loggedIn: !captcha && !hasLogin,
          browser: lastStatus,
          transport: 'remote-cdp',
          passiveListening: true,
          eventSource: 'ws',
          note: captcha ? '页面出现验证码，需人工处理' : hasLogin ? '未登录或登录态失效' : undefined,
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

    async listComments({ workId, limit = 20 }): Promise<CommentPage> {
      try {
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

    async extractFrames({ workId, seconds, fps }): Promise<Frame[]> {
      if (!opts.frameRunner) throw new NotSupportedError('未配置 ffmpeg 执行器')
      const meta = await this.getWork({ workId })
      const media = await this.fetchMedia({ workId })
      const source = media[0]?.url
      if (!source) throw new NotSupportedError('作品没有可读的视频流（可能是图集或需要登录）')

      const duration = meta.durationSeconds ?? media[0]?.durationSeconds ?? 0
      if (!duration) throw new NotSupportedError('无法获取视频时长（ffprobe 未就绪）')

      const dir = opts.framesDir ?? '/tmp/dsh-douyin-frames'
      const pattern = `${dir}/${workId}_%04d.jpg`
      const plan = planExtraction({
        input: source,
        outputPattern: pattern,
        durationSeconds: duration,
        fps,
        ...(seconds?.length ? { count: seconds.length } : {}),
      })
      const { frames } = await extractFrames(opts.frameRunner, plan, pattern)
      // 若调用方指定了时间点，用真实时间覆盖等距时间
      return frames.map((f, i) => ({ seconds: seconds?.[i] ?? f.seconds, localPath: f.path, bytes: 0 }))
    },

    async send(out: Outbound, operationId: string): Promise<SendReceipt> {
      if (readOnly) throw new OwnerReadOnlyError()

      // 公共评论：优先走 publish 接口（返回 cid 即确认）
      if (out.target.kind === 'comment') {
        try {
          const r = await api.publishComment({
            awemeId: out.target.workId,
            text: out.content,
            replyId: out.target.commentId,
          })
          if (r.cid) {
            return { status: 'confirmed', messageId: r.cid, at: now() }
          }
          return { status: 'uncertain', code: 'E_NO_CID', at: now() }
        } catch (e) {
          if (e instanceof DouyinApiError && /^E_STATUS_/.test(e.code)) {
            // 服务端明确拒绝（如 8610）→ failed，不重试
            return { status: 'failed', code: e.code, at: now() }
          }
          // 接口不可用 → 退 DOM，继续走下面的流程
        }
      }

      const kind = out.target.kind === 'comment' ? 'comment' : 'chat'
      if (out.target.kind === 'comment') await ensureWorkOpen(out.target.workId)
      else await page.navigate('https://www.douyin.com/chat')

      const focus = await call(SCRIPTS.focusInputScript(kind))
      if (focus.ok !== true) {
        return { status: 'failed', code: `E_${String(focus.reason ?? 'INPUT_NOT_FOUND').toUpperCase()}`, at: now() }
      }

      await page.type(out.content)
      const submit = await call(SCRIPTS.submitAndVerifyScript(kind, out.content))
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
