import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import type { Page } from 'playwright-core'
import { createSpiderChannel, mapSpiderSseEvent } from '../../src/channel/spider-adapter.ts'
import { decodeImSendResponse } from '../../src/channel/cdp-im-fallback.ts'
import { OwnerReadOnlyError } from '../../src/channel/contract.ts'
import { createUpstreamChannel } from '../../src/channel/upstream/channel.ts'
import type { FullUpstreamRuntime } from '../../src/channel/upstream/runtime.ts'
import { createRoutes } from '../../src/web/routes.ts'
import { openDb } from '../../src/store/db.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import type { ChannelEvent } from '../../src/types.ts'

test('SpiderChannel：Owner 强制只读拦截、评论/私信读写、风控错误码映射与 SSE 实时推送', async () => {
  const requests: string[] = []
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined
  const encoder = new TextEncoder()

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    requests.push(`${init?.method ?? 'GET'} ${url}`)
    if (url.includes('/events')) {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          sseController = c
          c.enqueue(encoder.encode(': connected\n\n'))
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.includes('/health')) {
      return new Response(JSON.stringify({ ok: true, loggedIn: true, note: 'ok' }), { status: 200 })
    }
    if (url.includes('/comments?')) {
      return new Response(
        JSON.stringify({ items: [{ commentId: 'c1', authorId: '82166024912', text: '@西街长安 你好', mentionIds: ['7497'] }], hasMore: false }),
        { status: 200 },
      )
    }
    if (url.includes('/send')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.content === 'TRIGGER_CAPTCHA') {
        return new Response(JSON.stringify({ ok: false, code: 'E_CHALLENGE', error: '触发滑块验证 captcha' }), { status: 502 })
      }
      return new Response(JSON.stringify({ ok: true, status: 'confirmed', messageId: 'sp-msg-1' }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 })
  }

  // 1) Owner 通道发消息在任何 HTTP 前即抛 OwnerReadOnlyError
  const owner = createSpiderChannel({ role: 'owner', endpoint: 'http://spider.local:9300', fetchImpl: fakeFetch, enableEvents: false })
  await assert.rejects(
    owner.channel.send({ target: { kind: 'dm', conversationId: 'c1' }, content: 'hi' }, 'op-owner'),
    OwnerReadOnlyError,
  )
  assert.equal(requests.some((r) => r.includes('/send')), false)
  const ownerComments = await owner.channel.listComments({ workId: 'w1', limit: 10 })
  assert.equal(ownerComments.items.length, 1)
  assert.equal(ownerComments.items[0].commentId, 'c1')
  await owner.close()

  // 2) Avatar 通道：SSE 实时推送 + 正常发送 + 滑块风控错误码映射
  const avatar = createSpiderChannel({ role: 'avatar', endpoint: 'http://spider.local:9300', avatarUid: '7497', fetchImpl: fakeFetch })
  const received: ChannelEvent[] = []
  avatar.channel.subscribe((e) => received.push(e))
  await new Promise((r) => setTimeout(r, 20))

  sseController?.enqueue(
    encoder.encode(
      `data: ${JSON.stringify({
        conversationId: '0:1:82166024912:7497',
        isGroup: false,
        seq: '9001',
        senderId: '82166024912',
        senderName: '南浔',
        text: 'spider 实时私信',
      })}\n\n`,
    ),
  )
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(received.length, 1)
  assert.equal(received[0].type, 'dm.received')
  assert.equal(received[0].text, 'spider 实时私信')
  assert.equal(avatar.stats().frames, 1)

  const okReceipt = await avatar.channel.send({ target: { kind: 'dm', conversationId: '0:1:82166024912:7497' }, content: '收到' }, 'op-1')
  assert.equal(okReceipt.status, 'confirmed')
  assert.equal(okReceipt.messageId, 'sp-msg-1')

  const riskReceipt = await avatar.channel.send({ target: { kind: 'dm', conversationId: '0:1:82166024912:7497' }, content: 'TRIGGER_CAPTCHA' }, 'op-2')
  assert.equal(riskReceipt.status, 'failed')
  assert.equal(riskReceipt.code, 'E_CHALLENGE_REQUIRED')

  // 3) mapSpiderSseEvent 跳过自己发的消息
  assert.equal(mapSpiderSseEvent({ conversationId: 'c1', seq: '1', senderId: '7497', text: 'self' }, 'avatar', '7497'), null)

  await avatar.close()
})

test('createUpstreamChannel：动态重取存活 Page（旧页关闭不报错）且私信发送规范多行换行并点击输入框', async () => {
  let pageVersion = 1
  const clickedPoints: Array<{ x: number; y: number }> = []
  let typed = ''

  const makeLivePage = (ver: number, role: string): Page => ({
    url: () => (role === 'dm' ? 'https://www.douyin.com/chat' : `https://www.douyin.com/note/7705836040930126457?v=${ver}`),
    goto: async () => null,
    bringToFront: async () => {},
    keyboard: {
      insertText: async (t: string) => { typed += t },
      press: async () => {},
    },
    mouse: {
      move: async () => {},
      click: async (x: number, y: number) => { clickedPoints.push({ x, y }) },
    },
    evaluate: async (expr: string) => {
      if (ver === 1 && role === 'main') throw new Error('Target page, context or browser has been closed')
      if (expr.includes('setCurConversation')) return JSON.stringify({ ok: true, via: 'conversationStore' })
      if (expr.includes('renderedConversationId') && expr.includes('title')) {
        return JSON.stringify({ ok: true, conversationId: '0:1:82166024912:7497', renderedConversationId: '0:1:82166024912:7497', title: '南浔' })
      }
      if (expr.includes('input_not_empty')) return JSON.stringify({ ok: true, tag: 'DIV' })
      if (expr.includes('curLoginUserInfo')) {
        return JSON.stringify({ ok: true, uid: '7497', conversationId: '0:1:82166024912:7497', renderedConversationId: '0:1:82166024912:7497', ids: ['10'] })
      }
      if (expr.includes('Math.min(40, r.width / 2)')) return JSON.stringify({ ok: true, x: 376, y: 660 })
      if (expr.includes('e2e-send-msg-btn, [data-e2e="chat-send-btn"]')) return JSON.stringify({ ok: true, x: 1290, y: 720 })
      if (expr.includes('previous.has(id)')) return JSON.stringify({ ok: true, verified: true, messageId: '11' })
      return JSON.stringify({ ok: true, items: [{ commentId: 'c-new', authorId: '82166024912', text: '@西街长安 测试', mentionIds: ['7497'] }] })
    },
  } as unknown as Page)

  const fakeUpstream: FullUpstreamRuntime = {
    bridge: { request: async () => ({ ok: true }), page: async (r) => makeLivePage(pageVersion, r), methods: [], commands: [], close: async () => {} },
    original: {},
    methods: ['comments'],
    async invoke() { return { ok: true } },
    page: async (r) => makeLivePage(pageVersion, r),
    libraries: { browser: async () => ({}), comments: async () => ({}), media: async () => ({}), bot: async () => ({}) },
    close: async () => {},
  }

  const { channel } = await createUpstreamChannel({
    role: 'avatar',
    endpoint: 'http://unused',
    directory: tmpdir(),
    upstream: fakeUpstream,
  })

  // 模拟启动后 main 页被关闭替换成新 Page v2：动态 getter 自动拿到 v2 不再抛 Target closed
  pageVersion = 2
  const page = await channel.listComments({ workId: '7705836040930126457', limit: 10 })
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].commentId, 'c-new')

  // 私信发送：带 \n 换行被规范成单行空格，并先真实鼠标点击输入框再点击发送按钮
  const receipt = await channel.send({ target: { kind: 'dm', conversationId: '0:1:82166024912:7497' }, content: '第一行\n\n第二行' }, 'op-newline')
  assert.equal(receipt.status, 'confirmed')
  assert.equal(typed, '第一行 第二行')
  assert.deepEqual(clickedPoints, [{ x: 376, y: 660 }, { x: 1290, y: 720 }])
})

test('Web Routes /api/douyin/spider/*：状态查询、扫码发起/轮询、登出与鉴权拦截', async () => {
  const db = openDb(':memory:')
  const cfg = structuredClone(DEFAULT_CONFIG)
  const called: string[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    called.push(`${init?.method ?? 'GET'} ${url}`)
    if (url.endsWith('/auth/status')) {
      return new Response(
        JSON.stringify({
          ok: true,
          spiderLoaded: true,
          owner: { role: 'owner', loggedIn: false },
          avatar: { role: 'avatar', loggedIn: true, uid: '7497', wsConnected: true },
        }),
        { status: 200 },
      )
    }
    if (url.includes('/auth/qr?role=avatar')) {
      return new Response(
        JSON.stringify({ ok: true, role: 'avatar', sessionId: 'sess-1', status: 'pending', qrImageDataUrl: 'data:image/png;base64,AAA' }),
        { status: 200 },
      )
    }
    if (url.includes('/auth/qr/status?role=avatar&sessionId=sess-1')) {
      return new Response(
        JSON.stringify({ ok: true, role: 'avatar', sessionId: 'sess-1', status: 'confirmed', uid: '7497', loggedIn: true }),
        { status: 200 },
      )
    }
    if (url.includes('/auth/session?role=avatar')) {
      return new Response(JSON.stringify({ ok: true, role: 'avatar', loggedIn: false }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
  }

  const routes = createRoutes({
    db,
    getConfig: () => cfg,
    adminToken: () => 'secret-tok',
    spiderEndpoint: () => 'http://spider.local:9300',
    activeBackend: () => 'spider',
    spiderFetch: fakeFetch,
  })
  const find = (method: string, path: string) => routes.find((r) => r.method === method && r.path === path)!

  // 未认证请求必须 401
  const denied = await find('GET', '/api/douyin/spider/status').handler({})
  assert.equal(denied.status, 401)

  // DSH 登录态直接放行
  const st = await find('GET', '/api/douyin/spider/status').handler({ dshAuthenticated: true })
  assert.equal(st.status, 200)
  assert.equal((st.body as { reachable: boolean; activeBackend: string }).reachable, true)
  assert.equal((st.body as { reachable: boolean; activeBackend: string }).activeBackend, 'spider')

  // 发起扫码
  const qr = await find('POST', '/api/douyin/spider/qr').handler({ dshAuthenticated: true, body: { role: 'avatar' } })
  assert.equal(qr.status, 200)
  assert.equal((qr.body as { sessionId: string }).sessionId, 'sess-1')

  // 轮询状态
  const poll = await find('GET', '/api/douyin/spider/qr/status').handler({
    dshAuthenticated: true,
    query: { role: 'avatar', sessionId: 'sess-1' },
  })
  assert.equal(poll.status, 200)
  assert.equal((poll.body as { status: string }).status, 'confirmed')

  // 退出登录
  const out = await find('DELETE', '/api/douyin/spider/session').handler({
    dshAuthenticated: true,
    query: { role: 'avatar' },
  })
  assert.equal(out.status, 200)
  assert.equal((out.body as { loggedIn: boolean }).loggedIn, false)

  // 非法 role 返回 400
  const badRole = await find('POST', '/api/douyin/spider/qr').handler({ dshAuthenticated: true, body: { role: 'admin' } })
  assert.equal(badRole.status, 400)

  assert.equal(called.length, 4)
  db.close()
})

test('SpiderChannel.send：客户端超时/断连返回 uncertain 禁止重发；未建连或明确 502 返回 failed', async () => {
  // 1) 超时（AbortError）→ uncertain / E_SEND_TIMEOUT（绝不自动重试造成双发）
  const slowFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
      })
    })
  const slowCh = createSpiderChannel({
    role: 'avatar',
    endpoint: 'http://spider.local:9300',
    enableEvents: false,
    timeoutMs: 30,
    fetchImpl: slowFetch,
  })
  const rTimeout = await slowCh.channel.send(
    { target: { kind: 'dm', conversationId: 'conv-1' }, content: '测试超时' },
    'op-timeout',
  )
  assert.equal(rTimeout.status, 'uncertain')
  assert.equal(rTimeout.code, 'E_SEND_TIMEOUT')
  await slowCh.close()

  // 2) 未建连（ECONNREFUSED）→ failed / E_SPIDER_UNREACHABLE
  const refusedFetch: typeof fetch = async () => {
    const err = new Error('fetch failed') as Error & { cause?: { code?: string } }
    err.cause = { code: 'ECONNREFUSED' }
    throw err
  }
  const refusedCh = createSpiderChannel({
    role: 'avatar',
    endpoint: 'http://spider.local:9300',
    enableEvents: false,
    fetchImpl: refusedFetch,
  })
  const rRefused = await refusedCh.channel.send(
    { target: { kind: 'dm', conversationId: 'conv-1' }, content: '测试未建连' },
    'op-refused',
  )
  assert.equal(rRefused.status, 'failed')
  assert.equal(rRefused.code, 'E_SPIDER_UNREACHABLE')
  await refusedCh.close()

  // 3) 明确 HTTP 502 JSON 响应 → failed / 保留具体业务码
  const errFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ ok: false, code: 'E_CONVERSATION_CONTEXT_MISSING', error: '缺少 ticket' }), { status: 501 })
  const errCh = createSpiderChannel({
    role: 'avatar',
    endpoint: 'http://spider.local:9300',
    enableEvents: false,
    fetchImpl: errFetch,
  })
  const rErr = await errCh.channel.send(
    { target: { kind: 'group', groupId: 'g-1' }, content: '测试缺 ticket' },
    'op-missing',
  )
  assert.equal(rErr.status, 'failed')
  assert.equal(rErr.code, 'E_CONVERSATION_CONTEXT_MISSING')
  await errCh.close()
})

function pbVarint(v: bigint): number[] {
  let n = v < 0n ? (1n << 64n) + v : v
  const out: number[] = []
  do {
    let b = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) b |= 0x80
    out.push(b)
  } while (n > 0n)
  return out
}

function pbTag(field: number, wire: number): number[] {
  return pbVarint(BigInt((field << 3) | wire))
}

function pbBytes(field: number, data: Uint8Array): number[] {
  return [...pbTag(field, 2), ...pbVarint(BigInt(data.length)), ...data]
}

function pbStr(field: number, s: string): number[] {
  return pbBytes(field, new TextEncoder().encode(s))
}

function pbInt(field: number, v: bigint): number[] {
  return [...pbTag(field, 0), ...pbVarint(v)]
}

test('decodeImSendResponse：准确识别 SEND_SUCCEED、8610 假成功与缺 body', () => {
  // 1) SEND_SUCCEED
  const smbOk = Uint8Array.from([
    ...pbInt(1, 7717331466879370809n),
    ...pbInt(3, 0n),
    ...pbInt(5, 0n),
  ])
  const bodyOk = Uint8Array.from(pbBytes(100, smbOk))
  const respOk = Uint8Array.from([
    ...pbInt(1, 100n),
    ...pbInt(3, 0n),
    ...pbStr(4, 'OK'),
    ...pbBytes(6, bodyOk),
    ...pbStr(7, 'log-ok'),
  ])
  const vOk = decodeImSendResponse(respOk, 200)
  assert.equal(vOk.ok, true)
  assert.equal(vOk.serverMessageId, '7717331466879370809')
  assert.equal(vOk.sendStatusName, 'SEND_SUCCEED')

  // 2) 外层 OK，内层 status=3 + check_code=2 + status_code=8610
  const smb8610 = Uint8Array.from([
    ...pbInt(3, 3n),
    ...pbInt(5, 2n),
    ...pbStr(6, '{"status_code":8610,"raw_check_code":2}'),
  ])
  const resp8610 = Uint8Array.from([
    ...pbInt(1, 100n),
    ...pbInt(3, 0n),
    ...pbStr(4, 'OK'),
    ...pbBytes(6, Uint8Array.from(pbBytes(100, smb8610))),
  ])
  const v8610 = decodeImSendResponse(resp8610, 200)
  assert.equal(v8610.ok, false)
  assert.equal(v8610.sendStatus, 3)
  assert.equal(v8610.sendStatusName, 'CHECK_MSG_NOT_PASS')
  assert.equal(v8610.checkCode, 2)
  assert.match(v8610.checkMessage, /8610/)

  // 3) 外层 OK 但缺失 send_message_body
  const respEmpty = Uint8Array.from([...pbInt(3, 0n), ...pbStr(4, 'OK')])
  const vEmpty = decodeImSendResponse(respEmpty, 200)
  assert.equal(vEmpty.ok, false)
  assert.equal(vEmpty.hasSendBody, false)
})

test('SpiderChannel.send：遇 E_IM_RISK_8610 自动切浏览器兜底并在冷却期内避免重复撞 8610', async () => {
  let clock = 1_000_000
  let spiderCalls = 0
  const fallbackCalls: string[] = []
  let spiderMode: '8610' | 'ok' = '8610'

  const fakeFetch: typeof fetch = async () => {
    spiderCalls += 1
    if (spiderMode === '8610') {
      return new Response(
        JSON.stringify({ ok: false, code: 'E_IM_RISK_8610', error: 'status=3(CHECK_MSG_NOT_PASS); check_code=2; {"status_code":8610}' }),
        { status: 502 },
      )
    }
    return new Response(JSON.stringify({ ok: true, status: 'confirmed', messageId: 'spider-real-1' }), { status: 200 })
  }

  const ch = createSpiderChannel({
    role: 'avatar',
    endpoint: 'http://spider.local:9300',
    enableEvents: false,
    fetchImpl: fakeFetch,
    now: () => clock,
    imRiskCooldownMs: 60_000,
    imFallbackSender: {
      async send(out) {
        fallbackCalls.push(out.content)
        return { status: 'confirmed', messageId: `cdp-${fallbackCalls.length}`, at: clock }
      },
    },
  })

  // 1) 首次打 spider 命中 8610 → 自动切浏览器兜底成功
  const r1 = await ch.channel.send({ target: { kind: 'dm', conversationId: 'conv-1' }, content: '第一条' }, 'op-1')
  assert.equal(r1.status, 'confirmed')
  assert.equal(r1.messageId, 'cdp-1')
  assert.equal(spiderCalls, 1)
  assert.deepEqual(fallbackCalls, ['第一条'])

  // 2) 冷却期内第二条直接走浏览器兜底，不再撞 spider
  clock += 10_000
  const r2 = await ch.channel.send({ target: { kind: 'dm', conversationId: 'conv-1' }, content: '第二条' }, 'op-2')
  assert.equal(r2.status, 'confirmed')
  assert.equal(r2.messageId, 'cdp-2')
  assert.equal(spiderCalls, 1)
  assert.deepEqual(fallbackCalls, ['第一条', '第二条'])

  // 3) 评论绝不走 IM 浏览器兜底
  const rComment = await ch.channel.send({ target: { kind: 'comment', workId: 'w1', commentId: 'c1' }, content: '评论' }, 'op-3')
  assert.equal(rComment.status, 'failed')
  assert.equal(spiderCalls, 2)
  assert.equal(fallbackCalls.length, 2)

  // 4) 冷却期过后再次探测 spider，恢复正常后直发成功
  clock += 70_000
  spiderMode = 'ok'
  const r3 = await ch.channel.send({ target: { kind: 'dm', conversationId: 'conv-1' }, content: '第三条' }, 'op-4')
  assert.equal(r3.status, 'confirmed')
  assert.equal(r3.messageId, 'spider-real-1')
  assert.equal(spiderCalls, 3)

  await ch.close()
})

test('SpiderChannel.send：浏览器兜底不可达时透传 E_IM_RISK_8610 便于熔断', async () => {
  const ch = createSpiderChannel({
    role: 'avatar',
    endpoint: 'http://spider.local:9300',
    enableEvents: false,
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, code: 'E_IM_RISK_8610', error: '8610' }), { status: 502 }),
    imFallbackSender: {
      async send() {
        return { status: 'failed', code: 'E_BROWSER_UNREACHABLE', at: Date.now() }
      },
    },
  })
  const r = await ch.channel.send({ target: { kind: 'dm', conversationId: 'conv-1' }, content: '测试不可达' }, 'op-unreach')
  assert.equal(r.status, 'failed')
  assert.equal(r.code, 'E_IM_RISK_8610')
  await ch.close()
})
