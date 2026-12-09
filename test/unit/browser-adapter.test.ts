import test from 'node:test'
import assert from 'node:assert/strict'
import { createBrowserChannel, type PageOps } from '../../src/channel/browser-adapter.ts'
import { selectorReport } from '../../src/channel/dom/selectors.ts'
import { DouyinApiError, type DouyinApi } from '../../src/channel/douyin-api.ts'

/** 强制走 DOM 路径：所有接口调用都失败 */
const noApi: DouyinApi = {
  commentList: async () => { throw new DouyinApiError('E_HTTP', 0, 'no api') },
  commentReplies: async () => { throw new DouyinApiError('E_HTTP', 0, 'no api') },
  publishComment: async () => { throw new DouyinApiError('E_HTTP', 0, 'no api') },
  deleteComment: async () => { throw new DouyinApiError('E_HTTP', 0, 'no api') },
  awemeDetail: async () => { throw new DouyinApiError('E_HTTP', 0, 'no api') },
  userPosts: async () => [],
  selfProfile: async () => ({}),
}

function fakePage(opts: { url?: string; responses?: unknown[] } = {}) {
  const queue = [...(opts.responses ?? [])]
  const typed: string[] = []
  const navigations: string[] = []
  const exprs: string[] = []
  const page: PageOps = {
    async eval(expr) {
      exprs.push(expr)
      if (!queue.length) throw new Error(`没有预置响应了（第 ${exprs.length} 次）`)
      return queue.shift()
    },
    async type(text) {
      typed.push(text)
    },
    async navigate(url) {
      navigations.push(url)
    },
    async currentUrl() {
      return opts.url ?? 'https://www.douyin.com/video/w1'
    },
  }
  return { page, typed, navigations, exprs }
}

test('读取评论：把页面结构映射成 CommentNode，标题等字段可缺省', async () => {
  const { page } = fakePage({
    responses: [
      {
        ok: true,
        count: 2,
        items: [
          { commentId: 'c1', authorId: '9009', authorName: '甲', text: '这是什么模型', replyCountText: '3', hasTextExtra: true },
          { commentId: 'c2', authorId: '9010', text: '同问' },
        ],
      },
    ],
  })
  const ch = createBrowserChannel({ role: 'owner', page, api: noApi })
  const pageRes = await ch.listComments({ workId: 'w1', limit: 20 })
  assert.equal(pageRes.workId, 'w1')
  assert.equal(pageRes.items.length, 2)
  assert.equal(pageRes.items[0]?.commentId, 'c1')
  assert.equal(pageRes.items[0]?.replyCount, 3)
  assert.equal(pageRes.items[1]?.authorName, undefined)
  assert.equal(pageRes.hasMore, false)
})

test('读取失败时抛 NotSupported 并带上页面给的原因，不返回空数组冒充成功', async () => {
  const { page } = fakePage({ responses: [{ ok: false, reason: 'root_not_found' }] })
  const ch = createBrowserChannel({ role: 'owner', page, api: noApi })
  await assert.rejects(() => ch.listComments({ workId: 'w1' }), /root_not_found/)
})

test('作品信息：拿到时长与图文标记', async () => {
  const { page } = fakePage({
    responses: [{ ok: true, workId: 'w1', title: '数码测评', author: '小林', durationSeconds: 42.5, isImages: false }],
  })
  const ch = createBrowserChannel({ role: 'owner', page, api: noApi })
  const meta = await ch.getWork({ workId: 'w1' })
  assert.equal(meta.title, '数码测评')
  assert.equal(meta.durationSeconds, 42.5)
  assert.equal(meta.isImages, false)
})

test('图集作品没有 video：返回空媒体列表，而不是伪造视频流', async () => {
  const { page } = fakePage({ responses: [{ ok: false, reason: 'no_video' }] })
  const ch = createBrowserChannel({ role: 'owner', page, api: noApi })
  assert.deepEqual(await ch.fetchMedia({ workId: 'w1' }), [])
})

test('发送评论：聚焦→输入→提交→回读，确认才算 confirmed', async () => {
  const { page, typed } = fakePage({
    responses: [
      { ok: true, visible: true }, // 目标评论可见
      { ok: true, tag: 'DIV' }, // focus
      { ok: true, verified: true }, // submit + verify
    ],
  })
  const ch = createBrowserChannel({ role: 'avatar', page, api: noApi })
  const receipt = await ch.send(
    { target: { kind: 'comment', workId: 'w1', commentId: 'c1' }, content: '这是 V4 模型' },
    'op-1',
  )
  assert.equal(receipt.status, 'confirmed')
  assert.deepEqual(typed, ['这是 V4 模型'])
})

test('回读不到自己的话 → uncertain，绝不自动重发', async () => {
  const { page } = fakePage({
    responses: [
      { ok: true, hit: true }, // verifyTarget
      { ok: true }, // openConversation 点击
      { conversationId: 'conv1' }, // 切换后回读确认
      { ok: true, tag: 'DIV' }, // focus
      { ok: true, verified: false }, // submit 回读失败
    ],
  })
  const ch = createBrowserChannel({ role: 'avatar', page, api: noApi })
  const receipt = await ch.send({ target: { kind: 'dm', conversationId: 'conv1' }, content: '在吗' }, 'op-2')
  assert.equal(receipt.status, 'uncertain')
  assert.equal(receipt.code, 'E_VERIFY_FAILED')
})

test('找不到输入框 → failed，带明确错误码', async () => {
  const { page } = fakePage({
    responses: [
      { ok: true, hit: true },
      { ok: true },
      { conversationId: 'conv1' },
      { ok: false, reason: 'input_not_found' },
    ],
  })
  const ch = createBrowserChannel({ role: 'avatar', page, api: noApi })
  const receipt = await ch.send({ target: { kind: 'dm', conversationId: 'conv1' }, content: 'x' }, 'op-3')
  assert.equal(receipt.status, 'failed')
  assert.match(String(receipt.code), /INPUT_NOT_FOUND/)
})

test('目标会话找不到 → 拒发，不带病发送', async () => {
  const { page, typed } = fakePage({ responses: [{ ok: true, hit: false }] })
  const ch = createBrowserChannel({ role: 'avatar', page, api: noApi })
  const receipt = await ch.send({ target: { kind: 'dm', conversationId: 'missing' }, content: 'hi' }, 'op-t')
  assert.equal(receipt.status, 'failed')
  assert.match(String(receipt.code), /E_TARGET_UNVERIFIED/)
  assert.deepEqual(typed, [], '未通过校验时绝不能输入内容')
})

test('Owner 通道发送：直接抛只读错误，连页面都不碰', async () => {
  const { page, exprs } = fakePage({ responses: [] })
  const ch = createBrowserChannel({ role: 'owner', page, api: noApi })
  await assert.rejects(
    () => ch.send({ target: { kind: 'dm', conversationId: 'c' }, content: 'x' }, 'op-4'),
    (e: Error & { code?: string }) => e.code === 'E_OWNER_READONLY',
  )
  assert.equal(exprs.length, 0)
})

test('状态：出现验证码/登录按钮即判定未登录', async () => {
  const captchaPage = fakePage({ responses: [{ ok: true, url: 'https://www.douyin.com/', captcha: true, hasLoginButton: false }] })
  const s1 = await createBrowserChannel({ role: 'avatar', page: captchaPage.page, api: noApi }).status()
  assert.equal(s1.loggedIn, false)
  assert.equal(s1.browser, 'down')
  assert.match(String(s1.note), /验证码/)

  const okPage = fakePage({ responses: [{ ok: true, captcha: false, hasLoginButton: false }] })
  const s2 = await createBrowserChannel({ role: 'avatar', page: okPage.page, api: noApi }).status()
  assert.equal(s2.loggedIn, true)
  assert.equal(s2.transport, 'remote-cdp')
})

test('抽帧：没有执行器就明确拒绝，不假装成功', async () => {
  const { page } = fakePage({ responses: [] })
  const ch = createBrowserChannel({ role: 'avatar', page, api: noApi })
  await assert.rejects(() => ch.extractFrames({ workId: 'w1' }), /未配置 ffmpeg 执行器/)
})

test('选择器自检：每个关键目标都有候选，不会出现空选择器', () => {
  const report = selectorReport()
  assert.ok(report.length >= 8)
  for (const r of report) assert.ok(r.candidates >= 1, `${r.key} 没有候选选择器`)
})


test('真实聊天发送路径：Enter 只触发一次，以新服务端消息 ID 确认', async () => {
  const f = fakePage({ responses: [
    {ok:true,hit:true}, {ok:true}, {conversationId:'pair'}, {ok:true}, {ok:true,tag:'DIV'},
    {ok:true,uid:'avatar',conversationId:'pair',ids:['old-id']}, {conversationId:'pair',renderedConversationId:'pair'}, {ok:false,reason:'submit_not_found'},
    {ok:true,verified:true,messageId:'server-new'},
  ] })
  let enters = 0
  f.page.pressEnter = async () => { enters++ }
  const ch = createBrowserChannel({role:'avatar',page:f.page,api:noApi})
  const result = await ch.send({target:{kind:'dm',conversationId:'pair'},content:'收到'},'op-live')
  assert.equal(enters,1)
  assert.equal(result.status,'confirmed')
  assert.equal(result.messageId,'server-new')
  assert.deepEqual(f.typed,['收到'])
})


test('同一浏览器通道的页面操作互斥，等待中的读取不会打断已开始的操作', async () => {
  let release!: (value: unknown) => void
  let entered!: () => void
  const firstEntered = new Promise<void>(r=>{entered=r})
  const hold = new Promise<unknown>(r=>{release=r})
  let calls=0
  const f=fakePage()
  f.page.eval=async()=>{calls++;if(calls===1){entered();return hold}return {ok:true,captcha:false,hasLoginButton:false}}
  const ch=createBrowserChannel({role:'avatar',page:f.page,api:noApi})
  const first=ch.listConversations()
  await firstEntered
  const second=ch.status()
  await new Promise(r=>setTimeout(r,5))
  assert.equal(calls,1)
  release({ok:true,items:[]})
  await Promise.all([first,second])
  assert.equal(calls,2)
})
