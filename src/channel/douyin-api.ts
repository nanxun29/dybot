import type { PageOps } from './browser-adapter.ts'

/**
 * 抖音 Web JSON 接口（页内 fetch，凭据走浏览器自己的 cookie）。
 *
 * 参数与路径**不是猜的**，取自可运行的参考实现：
 * - `research/vendor/douyin-cli/scripts/douyin.user.js:1083-1131`（MIT）
 *   comment/list、comment/list/reply、comment/publish、comment/delete、
 *   aweme/post、aweme/detail、general/search
 * - `research/vendor/dsh-bot-v2/dsh-aurabot/src/douyin/site.js:184`（行为规格）
 *
 * 注意：`comment/publish` 需要 `comment_send_celltime` / `comment_video_celltime`
 * 这类客户端时序字段，参考实现是算出来的——这里照同样的语义生成，不是随便填。
 */

export class DouyinApiError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.code = code
    this.status = status
    this.name = 'DouyinApiError'
  }
}

export interface CommentDto {
  cid: string
  text: string
  uid: string
  secUid?: string
  nickname?: string
  diggCount?: number
  replyTotal?: number
  createTime?: number
  /** 评论里 @ 到的 uid（来自 text_extra） */
  mentionUids?: string[]
  replies?: CommentDto[]
}

export interface AwemeDto {
  awemeId: string
  desc: string
  authorUid: string
  authorName?: string
  createTime?: number
  durationMs?: number
  isImages?: boolean
  videoUrl?: string
  coverUrl?: string
  images?: string[]
}

interface RawComment {
  cid?: string
  text?: string
  digg_count?: number
  reply_comment_total?: number
  create_time?: number
  user?: {
    uid?: string
    sec_uid?: string
    nickname?: string
  }
  text_extra?: Array<{ uid?: string; user_id?: string; type?: number }>
  reply_comment?: RawComment[] | null
}

interface RawAweme {
  aweme_id?: string
  desc?: string
  create_time?: number
  author?: { uid?: string; nickname?: string }
  video?: { duration?: number; play_addr?: { url_list?: string[] }; cover?: { url_list?: string[] } }
  images?: Array<{ url_list?: string[] }>
  aweme_type?: number
}

const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])

function mapComment(raw: RawComment): CommentDto {
  const mentionUids = asArray<{ uid?: string; user_id?: string }>(raw.text_extra)
    .map((t) => String(t.uid ?? t.user_id ?? ''))
    .filter(Boolean)
  return {
    cid: String(raw.cid ?? ''),
    text: String(raw.text ?? ''),
    uid: String(raw.user?.uid ?? ''),
    secUid: raw.user?.sec_uid,
    nickname: raw.user?.nickname,
    diggCount: typeof raw.digg_count === 'number' ? raw.digg_count : undefined,
    replyTotal: typeof raw.reply_comment_total === 'number' ? raw.reply_comment_total : undefined,
    createTime: typeof raw.create_time === 'number' ? raw.create_time : undefined,
    mentionUids: mentionUids.length ? mentionUids : undefined,
    replies: raw.reply_comment?.length ? raw.reply_comment.map(mapComment) : undefined,
  }
}

function mapAweme(raw: RawAweme): AwemeDto {
  const urls = raw.video?.play_addr?.url_list ?? []
  return {
    awemeId: String(raw.aweme_id ?? ''),
    desc: String(raw.desc ?? ''),
    authorUid: String(raw.author?.uid ?? ''),
    authorName: raw.author?.nickname,
    createTime: typeof raw.create_time === 'number' ? raw.create_time : undefined,
    durationMs: typeof raw.video?.duration === 'number' ? raw.video.duration : undefined,
    isImages: Boolean(raw.images?.length) || raw.aweme_type === 68,
    videoUrl: urls[0],
    coverUrl: raw.video?.cover?.url_list?.[0],
    images: raw.images?.map((i) => i.url_list?.[0] ?? '').filter(Boolean),
  }
}

/** 页内执行 fetch 的脚本：只回 {ok,status,body} 三个字段，解析放在外层 */
function fetchScript(path: string, params: Record<string, string>, opts: { method?: string; form?: Record<string, string> } = {}): string {
  const qs = JSON.stringify(params)
  const form = opts.form ? JSON.stringify(opts.form) : 'null'
  return `(async () => {
    try {
      const q = new URLSearchParams(${qs});
      // 参考实现会带上 webid/uifid（从 cookie 取），少这两个字段服务端容易返回空
      const cookie = (name) => (document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)')) || [])[1] || '';
      const webid = cookie('s_v_web_id') || cookie('webid');
      if (webid && !q.has('webid')) q.set('webid', webid);
      const uifid = cookie('UIFID');
      if (uifid && !q.has('uifid')) q.set('uifid', uifid);
      const form = ${form};
      const init = { method: ${JSON.stringify(opts.method ?? 'GET')}, credentials: 'include' };
      if (form) {
        init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
        init.body = new URLSearchParams(form).toString();
      }
      const res = await fetch(${JSON.stringify(path)} + '?' + q.toString(), init);
      const text = await res.text();
      return JSON.stringify({ ok: res.ok, status: res.status, body: text.length > 400000 ? text.slice(0, 400000) : text });
    } catch (e) { return JSON.stringify({ ok: false, status: 0, body: String(e && e.message || e) }) }
  })()`
}

export interface DouyinApi {
  commentList(input: { awemeId: string; cursor?: number; count?: number }): Promise<CommentDto[]>
  commentReplies(input: { awemeId: string; commentId: string; cursor?: number; count?: number }): Promise<CommentDto[]>
  publishComment(input: {
    awemeId: string
    text: string
    replyId?: string
    replyToReplyId?: string
    mentions?: Array<{ uid: string; secUid?: string; nickname?: string }>
  }): Promise<{ cid?: string; statusCode?: number }>
  deleteComment(cid: string): Promise<void>
  awemeDetail(awemeId: string): Promise<AwemeDto>
  userPosts(input: { secUid: string; cursor?: number; count?: number }): Promise<AwemeDto[]>
  selfProfile(): Promise<{ uid?: string; secUid?: string; nickname?: string }>
}

/** 客户端时序字段：参考实现按「页面已存活秒数」推算，这里同样处理 */
export function buildPublishForm(input: {
  awemeId: string
  text: string
  replyId?: string
  replyToReplyId?: string
  mentions?: Array<{ uid: string; secUid?: string; nickname?: string }>
  now?: number
  pageLoadedAt?: number
}): Record<string, string> {
  const now = input.now ?? Date.now()
  const pageLoadedAt = input.pageLoadedAt ?? now
  const sendCelltime = String(Math.floor((now - pageLoadedAt) / 1000) * 1000)
  const videoCelltime = String(Number(sendCelltime) + 5000 + Math.floor(Math.random() * 30_000))

  const textExtra = (input.mentions ?? []).map((m) => ({
    start: 0,
    end: 0,
    type: 1,
    hashtag_name: '',
    hashtag_id: '',
    user_id: '',
    uid: m.uid,
    sec_uid: m.secUid ?? '',
    nickname: m.nickname ?? '',
  }))

  const form: Record<string, string> = {
    aweme_id: input.awemeId,
    comment_send_celltime: sendCelltime,
    comment_video_celltime: videoCelltime,
    one_level_comment_rank: input.replyId ? '1' : '-1',
    paste_edit_method: Math.random() < 0.9 ? 'non_paste' : 'paste',
    text: input.text,
    text_extra: JSON.stringify(textExtra),
  }
  if (input.replyId) form.reply_id = input.replyId
  if (input.replyToReplyId) form.reply_to_reply_id = input.replyToReplyId
  return form
}

export function createDouyinApi(page: PageOps, opts: { now?: () => number; pageLoadedAt?: number } = {}): DouyinApi {
  const now = opts.now ?? (() => Date.now())

  const call = async (
    path: string,
    params: Record<string, string | number | undefined>,
    o: { method?: string; form?: Record<string, string> } = {},
  ): Promise<Record<string, unknown>> => {
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) clean[k] = String(v)
    // 公共参数：参考实现每条请求都带
    clean.app_name ??= 'aweme'
    clean.item_type ??= '0'

    const raw = (await page.eval(fetchScript(path, clean, o))) as { ok?: boolean; status?: number; body?: string }
    if (!raw?.ok) {
      throw new DouyinApiError('E_HTTP', Number(raw?.status ?? 0), String(raw?.body ?? '请求失败').slice(0, 300))
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(String(raw.body ?? '{}')) as Record<string, unknown>
    } catch {
      throw new DouyinApiError('E_PARSE', Number(raw.status ?? 200), '返回不是 JSON（可能被风控拦截）')
    }
    const code = parsed.status_code
    if (typeof code === 'number' && code !== 0) {
      throw new DouyinApiError(`E_STATUS_${code}`, Number(raw.status ?? 200), `接口返回 status_code=${code}`)
    }
    return parsed
  }

  return {
    async commentList({ awemeId, cursor = 0, count = 20 }) {
      const r = await call('/aweme/v1/web/comment/list/', {
        aweme_id: awemeId,
        cursor,
        count,
        pc_img_format: 'webp',
        cut_version: '1',
      })
      return asArray<RawComment>(r.comments).map(mapComment)
    },

    async commentReplies({ awemeId, commentId, cursor = 0, count = 10 }) {
      const r = await call('/aweme/v1/web/comment/list/reply/', {
        aweme_id: awemeId,
        comment_id: commentId,
        cursor,
        count,
        pc_img_format: 'webp',
        cut_version: '1',
      })
      return asArray<RawComment>(r.comments).map(mapComment)
    },

    async publishComment(input) {
      const form = buildPublishForm({
        ...input,
        now: now(),
        pageLoadedAt: opts.pageLoadedAt,
      })
      const r = await call('/aweme/v1/web/comment/publish/', { aweme_id: input.awemeId }, { method: 'POST', form })
      const c = r.comment as RawComment | undefined
      return { cid: c?.cid ? String(c.cid) : undefined, statusCode: typeof r.status_code === 'number' ? r.status_code : undefined }
    },

    async deleteComment(cid) {
      await call('/aweme/v1/web/comment/delete', { cid, channel_id: '0', app_name: 'aweme' }, { method: 'POST', form: {} })
    },

    async awemeDetail(awemeId) {
      const r = await call('/aweme/v1/web/aweme/detail/', { aweme_id: awemeId })
      const detail = r.aweme_detail as RawAweme | undefined
      if (!detail) throw new DouyinApiError('E_NOT_FOUND', 200, `作品 ${awemeId} 无详情（可能已删除或需登录）`)
      return mapAweme(detail)
    },

    async userPosts({ secUid, cursor = 0, count = 18 }) {
      const r = await call('/aweme/v1/web/aweme/post/', {
        sec_user_id: secUid,
        max_cursor: cursor,
        count,
        locate_query: 'false',
        show_live_replay_strategy: '1',
        need_time_list: '1',
        time_list_query: '0',
        cut_version: '1',
        publish_video_strategy_type: '2',
        from_user_page: '1',
      })
      return asArray<RawAweme>(r.aweme_list).map(mapAweme)
    },

    async selfProfile() {
      const r = await call('/aweme/v1/web/user/profile/self/', {
        publish_video_strategy_type: 2,
        source: 'channel_pc_web',
        personal_center_strategy: 1,
      })
      const user = (r.user ?? {}) as { uid?: string; sec_uid?: string; nickname?: string }
      return { uid: user.uid ? String(user.uid) : undefined, secUid: user.sec_uid, nickname: user.nickname }
    },
  }
}

export { mapComment, mapAweme }
