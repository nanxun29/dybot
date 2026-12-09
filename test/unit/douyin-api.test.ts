import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPublishForm, createDouyinApi, DouyinApiError, mapAweme, mapComment } from '../../src/channel/douyin-api.ts'
import { createBrowserChannel, type PageOps } from '../../src/channel/browser-adapter.ts'

function pageReturning(responses: unknown[]) {
  const queue = [...responses]
  const exprs: string[] = []
  const page: PageOps = {
    async eval(expr) {
      exprs.push(expr)
      if (!queue.length) throw new Error('响应队列空了')
      return queue.shift()
    },
    async type() {},
    async navigate() {},
    async currentUrl() {
      return 'https://www.douyin.com/video/w1'
    },
  }
  return { page, exprs }
}

const json = (obj: unknown, status = 200) => ({ ok: true, status, body: JSON.stringify(obj) })

test('评论映射：cid/uid/楼中楼/以及 text_extra 里的 @ uid', () => {
  const dto = mapComment({
    cid: 'c1',
    text: '@小林 这个模型是什么',
    digg_count: 12,
    reply_comment_total: 3,
    create_time: 1700000000,
    user: { uid: '9009', sec_uid: 'SEC1', nickname: '甲' },
    text_extra: [{ uid: '1001', type: 1 }, { user_id: '2002' }],
    reply_comment: [{ cid: 'c1r1', text: '同问', user: { uid: '9010' } }],
  })
  assert.equal(dto.cid, 'c1')
  assert.equal(dto.uid, '9009')
  assert.equal(dto.replyTotal, 3)
  assert.deepEqual(dto.mentionUids, ['1001', '2002'])
  assert.equal(dto.replies?.[0]?.cid, 'c1r1')
})

test('作品映射：视频地址、图集、时长', () => {
  const video = mapAweme({
    aweme_id: 'w1',
    desc: '数码测评',
    author: { uid: '8888', nickname: '小林' },
    video: { duration: 42_500, play_addr: { url_list: ['https://v/a.mp4'] } },
  })
  assert.equal(video.videoUrl, 'https://v/a.mp4')
  assert.equal(video.durationMs, 42_500)
  assert.equal(video.isImages, false)

  const images = mapAweme({ aweme_id: 'w2', images: [{ url_list: ['https://i/1.jpg'] }, { url_list: ['https://i/2.jpg'] }] })
  assert.equal(images.isImages, true)
  assert.equal(images.images?.length, 2)
})

test('publish 表单：客户端时序字段与 reply_id 都按参考实现的语义生成', () => {
  const form = buildPublishForm({
    awemeId: 'w1',
    text: '这是 V4',
    replyId: 'c1',
    mentions: [{ uid: '1001', secUid: 'SEC1', nickname: '小林' }],
    now: 10_000,
    pageLoadedAt: 4_000,
  })
  assert.equal(form.aweme_id, 'w1')
  assert.equal(form.reply_id, 'c1')
  assert.equal(form.one_level_comment_rank, '1', '回复评论时必须标记层级')
  assert.equal(Number(form.comment_video_celltime) > Number(form.comment_send_celltime), true)
  const extra = JSON.parse(form.text_extra!) as Array<{ uid: string; sec_uid: string }>
  assert.equal(extra[0]?.uid, '1001')
  assert.equal(extra[0]?.sec_uid, 'SEC1')

  const top = buildPublishForm({ awemeId: 'w1', text: '一级评论' })
  assert.equal(top.one_level_comment_rank, '-1')
  assert.equal(top.reply_id, undefined)
})

test('接口：commentList 走页内 fetch 并解析', async () => {
  const { page, exprs } = pageReturning([
    json({ status_code: 0, comments: [{ cid: 'c1', text: 'hi', user: { uid: '9009' } }] }),
  ])
  const api = createDouyinApi(page)
  const list = await api.commentList({ awemeId: 'w1', count: 20 })
  assert.equal(list.length, 1)
  assert.equal(list[0]?.cid, 'c1')
  assert.match(exprs[0]!, /comment\/list/)
  assert.match(exprs[0]!, /credentials: 'include'/, '必须带浏览器自己的凭据')
})

test('接口：status_code 非 0 视为失败，不返回空数组冒充成功', async () => {
  const { page } = pageReturning([json({ status_code: 2154, comments: [] })])
  const api = createDouyinApi(page)
  await assert.rejects(() => api.commentList({ awemeId: 'w1' }), (e: Error & { code?: string }) => e.code === 'E_STATUS_2154')
})

test('接口：返回非 JSON（风控页）时报 E_PARSE', async () => {
  const { page } = pageReturning([{ ok: true, status: 200, body: '<html>验证码</html>' }])
  const api = createDouyinApi(page)
  await assert.rejects(() => api.commentList({ awemeId: 'w1' }), (e: Error & { code?: string }) => e.code === 'E_PARSE')
})

test('接口：HTTP 失败带上状态码，便于区分风控与网络', async () => {
  const { page } = pageReturning([{ ok: false, status: 403, body: 'forbidden' }])
  const api = createDouyinApi(page)
  await assert.rejects(
    () => api.awemeDetail('w1'),
    (e: Error & { code?: string; status?: number }) => e.code === 'E_HTTP' && e.status === 403,
  )
})

test('通道：评论读取优先用接口，接口挂了才退 DOM', async () => {
  const { page } = pageReturning([json({ status_code: 0, comments: [{ cid: 'c9', text: '接口来的', user: { uid: '9009' } }] })])
  const ch = createBrowserChannel({ role: 'avatar', page, allowUnofficialApi: true })
  const res = await ch.listComments({ workId: 'w1', limit: 20 })
  assert.equal(res.items[0]?.commentId, 'c9')
  assert.equal(res.items[0]?.text, '接口来的')
})

test('写路径不走非公开接口：发送只经浏览器 UI', async () => {
  let publishCalled = 0
  const api = {
    commentList: async () => [],
    commentReplies: async () => [],
    publishComment: async () => { publishCalled += 1; return { cid: 'x' } },
    deleteComment: async () => {},
    awemeDetail: async () => ({ awemeId: 'w1', desc: '', authorUid: '', isImages: false }),
    userPosts: async () => [],
    selfProfile: async () => ({}),
  }
  const { page } = pageReturning([{ ok: true, visible: true }, { ok: true, tag: 'DIV' }, { ok: true, verified: true }])
  const ch = createBrowserChannel({ role: 'avatar', page, api })
  const receipt = await ch.send({ target: { kind: 'comment', workId: 'w1', commentId: 'c1' }, content: '答：V4' }, 'op-9')
  assert.equal(receipt.status, 'confirmed')
  assert.equal(publishCalled, 0, 'publish 接口不得进入发送链路')
})

test('接口读取默认关闭：未显式开启时不会调用 commentList', async () => {
  const { page, exprs } = pageReturning([{ ok: true, items: [], count: 0 }])
  const ch = createBrowserChannel({ role: 'avatar', page })
  await ch.listComments({ workId: 'w1' })
  assert.equal(exprs.some((e) => e.includes('comment/list')), false, '默认必须走 DOM，不碰非公开接口')
})
