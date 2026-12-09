import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { tmpdir } from 'node:os'
import type { Page } from 'playwright-core'
import {
  parseChatStoreMessage,
  buildChatStoreChannelEvent,
  readConversationSnapshotScript,
  installChatStoreObserverScript,
} from '../../src/channel/cdp/chat-store-observer.ts'
import {
  classifyTapUrl,
  parseCommentListPayload,
  parseNoticePayload,
  NetworkResponseTap,
} from '../../src/channel/cdp/network-tap.ts'
import type { CdpLike } from '../../src/channel/cdp/ws-observer.ts'
import type { CdpEvent } from '../../src/channel/cdp/client.ts'
import { createUpstreamChannel } from '../../src/channel/upstream/channel.ts'
import type { FullUpstreamRuntime } from '../../src/channel/upstream/runtime.ts'
import { openDb } from '../../src/store/db.ts'
import { createCursorStore } from '../../src/store/repos.ts'
import { createMockChannel } from '../../src/channel/mock-adapter.ts'
import { Pipeline } from '../../src/runtime/pipeline.ts'
import { Scheduler } from '../../src/runtime/scheduler.ts'
import { WatcherBus } from '../../src/runtime/watchers.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'

test('ChatStoreObserver 解析器：过滤系统火花提示、解析文本 @ 与视频分享卡、跳过自己消息', () => {
  // 1) 系统火花提示（type=1）被过滤
  assert.equal(
    parseChatStoreMessage({
      conversationId: 'g1',
      isGroup: true,
      seq: '101',
      senderId: 'u1',
      msgType: 1,
      content: JSON.stringify({ aweType: 239, tips: '再连续互聊 2 天可点亮 火花标识' }),
    }),
    null,
  )

  // 2) 群聊文本消息 + ext['s:mentioned_users'] 提取 @ UID
  const parsed = parseChatStoreMessage({
    conversationId: '7717004447167070757',
    isGroup: true,
    conversationName: '西街长安, 南浔',
    seq: '7717155093526857275',
    senderId: '82166024912',
    senderName: '南浔',
    msgType: 7,
    createdAt: '2026-12-09T04:23:11.000Z',
    content: JSON.stringify({ text: '@西街长安 你好', richTextInfos: [{ uid: '7497125513350530106' }] }),
    ext: { 's:mentioned_users': '7497125513350530106' },
  })
  assert.ok(parsed)
  assert.equal(parsed.text, '@西街长安 你好')
  assert.deepEqual(parsed.mentionedUserIds, ['7497125513350530106'])

  const evt = buildChatStoreChannelEvent(parsed, '7497125513350530106')
  assert.ok(evt)
  assert.equal(evt.type, 'group.mention')
  assert.equal(evt.id, 'group:7717004447167070757:seq:7717155093526857275')
  assert.equal(evt.source, 'ws')
  assert.equal(evt.actorName, '南浔')

  // 3) 自己发的消息不生成入站事件
  assert.equal(
    buildChatStoreChannelEvent({ ...parsed, senderId: '7497125513350530106' }, '7497125513350530106'),
    null,
  )

  // 4) 分享视频卡（type=110）提取 workId 与摘要文本
  const vid = parseChatStoreMessage({
    conversationId: '0:1:129:7497',
    isGroup: false,
    seq: '200',
    senderId: '129',
    msgType: 110,
    content: JSON.stringify({ aweme_info: { aweme_id: '7705836040930126457', desc: '测试视频标题' } }),
  })
  assert.ok(vid)
  assert.equal(vid.mediaKind, 'video-card')
  assert.equal(vid.workId, '7705836040930126457')
  assert.match(vid.text, /测试视频标题/)

  // 5) 无正文图片/语音/表情自动填充占位文本，不再传空字符串
  const img = parseChatStoreMessage({
    conversationId: '0:1:82166024912:7497',
    isGroup: false,
    seq: '201',
    senderId: '82166024912',
    msgType: 27,
    content: JSON.stringify({ image_url: 'https://example.com/a.jpg' }),
  })
  assert.ok(img)
  assert.equal(img.mediaKind, 'image')
  assert.equal(img.text, '[图片]')
})

test('ChatStoreObserver 页内脚本：读取 MobX 快照、初始播种不重放、observe_ 实时推送与清理', () => {
  const listeners: Array<(change: unknown) => void> = []
  const data = new Map<string, Record<string, unknown>>([
    [
      '0:1:82166024912:7497',
      {
        id: '0:1:82166024912:7497',
        type: 1,
        unreadCount: 0,
        updatedAt: '2026-12-09T04:00:00.000Z',
        toParticipantUserId: '82166024912',
        lastMessage: { serverId: '100', sender: '82166024912', type: 7, content: '{"text":"旧消息"}' },
      },
    ],
  ])
  const strangerData = new Map<string, Record<string, unknown>>([
    [
      '0:1:999:7497',
      {
        id: '0:1:999:7497',
        type: 1,
        unreadCount: 1,
        updatedAt: '2026-12-09T04:05:00.000Z',
        toParticipantUserId: '999',
        lastMessage: { serverId: '105', sender: '999', type: 7, content: '{"text":"陌生人你好"}' },
      },
    ],
  ])
  const makeObservableMap = (m: Map<string, Record<string, unknown>>) => ({
    entries: () => m.entries(),
    has: (k: string) => m.has(k),
    observe_(fn: (change: unknown) => void) {
      listeners.push(fn)
      return () => {
        const idx = listeners.indexOf(fn)
        if (idx >= 0) listeners.splice(idx, 1)
      }
    },
  })

  const pushed: string[] = []
  let cleared = false
  const win: Record<string, unknown> = {
    conversationStore: {
      conversationMap: makeObservableMap(data),
      strangerConversationMap: makeObservableMap(strangerData),
    },
    userInfoStore: {
      usersInfoMap: new Map([
        ['u1', { uid: '82166024912', nickname: '南浔' }],
        ['u2', { uid: '999', nickname: '路人甲' }],
      ]),
    },
    __dybotChatPush: (s: string) => pushed.push(s),
  }
  const ctx = {
    window: win,
    setInterval: () => 42,
    clearInterval: () => { cleared = true },
  }

  // 1) 内存快照同时合并主列表与陌生人箱，按时间倒序且解出昵称
  const snap = JSON.parse(runInNewContext(readConversationSnapshotScript(10), ctx))
  assert.equal(snap.ok, true)
  assert.equal(snap.items.length, 2)
  assert.equal(snap.items[0].conversationId, '0:1:999:7497')
  assert.equal(snap.items[0].name, '路人甲')
  assert.equal(snap.items[1].name, '南浔')

  // 2) 安装监听：初始播种 2 条，不触发历史推送
  const installed = JSON.parse(runInNewContext(installChatStoreObserverScript(1500), ctx))
  assert.equal(installed.ok, true)
  assert.equal(installed.seeded, 2)
  assert.equal(pushed.length, 0)

  // 3) 模拟新消息到达触发 MobX observe_
  const updatedConv = {
    id: '0:1:82166024912:7497',
    type: 1,
    toParticipantUserId: '82166024912',
    lastMessage: { serverId: '108', sender: '82166024912', type: 7, content: '{"text":"实时新消息"}' },
  }
  data.set('0:1:82166024912:7497', updatedConv)
  for (const fn of listeners) fn({ type: 'update', name: '0:1:82166024912:7497', newValue: updatedConv })
  // 同 seq 再触发一次不会重复推送
  for (const fn of listeners) fn({ type: 'update', name: '0:1:82166024912:7497', newValue: updatedConv })
  assert.equal(pushed.length, 1)
  const payload = JSON.parse(pushed[0])
  assert.equal(payload.seq, '108')
  assert.equal(payload.senderName, '南浔')

  // 4) 清理定时器与 MobX disposer
  ;(win.__dybotChatObserverStop as () => void)()
  assert.equal(cleared, true)
  assert.equal(listeners.length, 0)
})

test('NetworkResponseTap：只读捕获评论列表、楼中楼与通知（含精确 workId/commentId）', async () => {
  assert.equal(classifyTapUrl('https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=7705836040930126457')?.kind, 'comment_list')
  assert.equal(classifyTapUrl('https://www.douyin.com/aweme/v1/web/comment/list/reply/?item_id=7705836040930126457&comment_id=c1')?.kind, 'comment_reply')
  assert.equal(classifyTapUrl('https://www.douyin.com/aweme/v1/web/notice/?count=20')?.kind, 'notice')
  assert.equal(classifyTapUrl('https://evil.example.com/aweme/v1/web/notice/'), null)

  let listener: ((e: CdpEvent) => void) | undefined
  const bodies = new Map<string, string>([
    [
      'req-c',
      JSON.stringify({
        has_more: 1,
        comments: [
          {
            cid: 'c-1',
            aweme_id: '7705836040930126457',
            text: '@西街长安 帮我看下',
            create_time: 1796790000,
            reply_comment_total: 1,
            user: { uid: '82166024912', nickname: '南浔' },
            text_extra: [{ user_id: '7497125513350530106' }],
            reply_comment: [{ cid: 'r-1', text: '收到', user: { uid: '7497125513350530106', nickname: '西街长安' } }],
          },
        ],
      }),
    ],
    [
      'req-n',
      JSON.stringify({
        notice_lists: [
          {
            notice_list: [
              {
                create_time: 1796790100,
                at: {
                  content: '@西街长安 来看看',
                  user_info: { uid: '82166024912', nickname: '南浔' },
                  aweme: { aweme_id: '999888777' },
                  comment: { cid: 'cid-999' },
                },
              },
            ],
          },
        ],
      }),
    ],
  ])
  const cdp: CdpLike = {
    async send(method, params) {
      if (method === 'Network.getResponseBody') {
        const body = bodies.get(String(params?.requestId ?? ''))
        return { body: body ?? '', base64Encoded: false }
      }
      return {}
    },
    on(fn) {
      listener = fn
      return () => { listener = undefined }
    },
  }

  let clock = 1_000_000
  const tap = new NetworkResponseTap({ ttlMs: 60_000, now: () => clock })
  tap.attach(cdp)

  listener?.({
    method: 'Network.responseReceived',
    params: { requestId: 'req-c', response: { url: 'https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=7705836040930126457', status: 200 } },
  })
  listener?.({ method: 'Network.loadingFinished', params: { requestId: 'req-c' } })

  listener?.({
    method: 'Network.responseReceived',
    params: { requestId: 'req-n', response: { url: 'https://www.douyin.com/aweme/v1/web/notice/?count=20', status: 200 } },
  })
  listener?.({ method: 'Network.loadingFinished', params: { requestId: 'req-n' } })

  await new Promise((r) => setTimeout(r, 20))

  const cmts = tap.getComments('7705836040930126457')
  assert.ok(cmts)
  assert.equal(cmts.items.length, 1)
  assert.equal(cmts.items[0].commentId, 'c-1')
  assert.deepEqual(cmts.items[0].mentionIds, ['7497125513350530106'])
  assert.deepEqual(cmts.items[0].repliedAuthorIds, ['7497125513350530106'])

  const notices = tap.getNotifications(10)
  assert.ok(notices)
  assert.equal(notices.items.length, 1)
  assert.equal(notices.items[0].kind, 'mention')
  assert.equal(notices.items[0].workId, '999888777')
  assert.equal(notices.items[0].commentId, 'cid-999')
  assert.equal(notices.items[0].hasLocator, true)

  // TTL 过期后不再返回陈旧缓存
  clock += 65_000
  assert.equal(tap.getComments('7705836040930126457'), undefined)
  assert.equal(tap.getNotifications(10), undefined)
  tap.stop()

  // 纯解析函数对坏输入安全兜底
  assert.deepEqual(parseCommentListPayload(null), { items: [], hasMore: false })
  assert.deepEqual(parseNoticePayload('invalid'), [])
})

test('WatcherBus 实时推送与轮询共用游标和去重，绝不重复触发', async () => {
  const db = openDb(':memory:')
  try {
    const cfg = structuredClone(DEFAULT_CONFIG)
    cfg.runtime.mode = 'observe'
    cfg.accounts.owner.uid = '82166024912'
    cfg.accounts.avatar.uid = '7497125513350530106'
    cfg.features.privateMessage.enabled = true
    cfg.features.privateMessage.allowOwner = true

    const owner = createMockChannel({ role: 'owner' })
    const avatar = createMockChannel({ role: 'avatar' })
    const cursors = createCursorStore(db)
    const pipeline = new Pipeline({ db, getConfig: () => cfg, owner, avatar, compose: () => 'x' })
    const bus = new WatcherBus({
      pipeline,
      owner,
      avatar,
      ctx: { ownerUid: '82166024912', avatarUid: '7497125513350530106' },
      cursors,
    })

    bus.start(60_000)
    // 通过实时推送注入一条私信
    avatar.emit({
      id: 'dm:0:1:82166024912:7497125513350530106:seq:500',
      type: 'dm.received',
      at: Date.now(),
      receivedBy: 'avatar',
      sendAs: 'avatar',
      actorId: '82166024912',
      actorName: '南浔',
      conversationId: '0:1:82166024912:7497125513350530106',
      seq: '500',
      text: '秒推测试',
      confidence: 'high',
      source: 'ws',
    })
    // 同一 seq 再推一次应被游标直接拦截
    avatar.emit({
      id: 'dm:0:1:82166024912:7497125513350530106:seq:500',
      type: 'dm.received',
      at: Date.now(),
      receivedBy: 'avatar',
      sendAs: 'avatar',
      actorId: '82166024912',
      conversationId: '0:1:82166024912:7497125513350530106',
      seq: '500',
      text: '秒推测试',
      confidence: 'high',
      source: 'ws',
    })
    await bus.whenIdle()
    bus.stop()

    assert.equal(cursors.get('dm:0:1:82166024912:7497125513350530106'), '500')
    const count = (db.prepare('SELECT count(*) as c FROM events').get() as { c: number }).c
    assert.equal(count, 1)
  } finally {
    db.close()
  }
})

test('createUpstreamChannel：内存 Store 快照免调 dmList、setCurConversation 快速发送、NetworkTap 优先命中评论与通知', async () => {
  const upstreamCalls: string[] = []
  let typedText = ''
  let pressedEnter = false

  const makePage = (role: string): Page => ({
    url: () => (role === 'dm' ? 'https://www.douyin.com/chat' : 'https://www.douyin.com/user/self'),
    goto: async () => null,
    keyboard: {
      insertText: async (ch: string) => { typedText += ch },
      press: async (k: string) => { if (k === 'Enter') pressedEnter = true },
    },
    mouse: { click: async () => {} },
    evaluate: async (expr: string) => {
      if (expr.includes('setCurConversation')) {
        return JSON.stringify({ ok: true, via: 'conversationStore' })
      }
      if (expr.includes('store_unavailable') && expr.includes('strangerConversationMap')) {
        return JSON.stringify({
          ok: true,
          total: 1,
          items: [{ conversationId: '0:1:82166024912:7497', name: '南浔', isGroup: false, lastMessageId: '800', lastSenderId: '82166024912' }],
        })
      }
      if (expr.includes('renderedConversationId') && expr.includes('title')) {
        return JSON.stringify({ ok: true, conversationId: '0:1:82166024912:7497', renderedConversationId: '0:1:82166024912:7497', title: '南浔' })
      }
      if (expr.includes('input_not_empty')) return JSON.stringify({ ok: true, tag: 'DIV' })
      if (expr.includes('curLoginUserInfo')) {
        return JSON.stringify({ ok: true, uid: '7497', conversationId: '0:1:82166024912:7497', renderedConversationId: '0:1:82166024912:7497', ids: ['800'] })
      }
      if (expr.includes('submit_not_found')) return JSON.stringify({ ok: false, reason: 'submit_not_found' })
      if (expr.includes('previous.has(id)')) return JSON.stringify({ ok: true, verified: true, messageId: '801' })
      if (expr.includes('onMouseEnter')) return JSON.stringify({ ok: true, triggered: 1, open: true })
      return JSON.stringify({ ok: true })
    },
  } as unknown as Page)

  const pages = { main: makePage('main'), notify: makePage('notify'), dm: makePage('dm') }
  const tap = new NetworkResponseTap()
  // 注入模拟评论与通知旁路捕获
  let cdpListener: ((e: CdpEvent) => void) | undefined
  tap.attach({
    async send(method, params) {
      if (method === 'Network.getResponseBody' && params?.requestId === 'r1') {
        return {
          body: JSON.stringify({
            has_more: 0,
            comments: [{ cid: 'cid-tap-1', aweme_id: 'w-tap', text: '@西街长安 测试', user: { uid: '82166024912', nickname: '南浔' }, text_extra: [{ user_id: '7497' }] }],
          }),
        }
      }
      if (method === 'Network.getResponseBody' && params?.requestId === 'r2') {
        return {
          body: JSON.stringify({
            notice_list: [{ create_time: 1796790000, at: { content: '@西街长安', user_info: { uid: '82166024912', nickname: '南浔' }, aweme: { aweme_id: 'w-other' }, comment: { cid: 'c-other' } } }],
          }),
        }
      }
      return {}
    },
    on(fn) { cdpListener = fn; return () => {} },
  })
  cdpListener?.({ method: 'Network.responseReceived', params: { requestId: 'r1', response: { url: 'https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=w-tap', status: 200 } } })
  cdpListener?.({ method: 'Network.loadingFinished', params: { requestId: 'r1' } })
  cdpListener?.({ method: 'Network.responseReceived', params: { requestId: 'r2', response: { url: 'https://www.douyin.com/aweme/v1/web/notice/?count=20', status: 200 } } })
  cdpListener?.({ method: 'Network.loadingFinished', params: { requestId: 'r2' } })
  await new Promise((r) => setTimeout(r, 20))

  const fakeUpstream: FullUpstreamRuntime = {
    bridge: { request: async () => ({ ok: true }), page: async (r) => pages[r], methods: [], commands: [], close: async () => {} },
    original: {},
    methods: ['dmList', 'comments', 'notifyList', 'notifyClose'],
    async invoke(method) {
      upstreamCalls.push(method)
      return { ok: true, items: [] }
    },
    page: async (r) => pages[r],
    libraries: { browser: async () => ({}), comments: async () => ({}), media: async () => ({}), bot: async () => ({}) },
    close: async () => {},
  }

  const { channel } = await createUpstreamChannel({
    role: 'avatar',
    endpoint: 'http://unused',
    directory: tmpdir(),
    upstream: fakeUpstream,
    networkTap: tap,
    useMemoryStore: true,
  })

  // 1) listConversations 直接走内存快照，零 dmList 调用
  const convs = await channel.listConversations({ limit: 20 })
  assert.equal(convs.length, 1)
  assert.equal(convs[0].lastMessageId, '800')
  assert.equal(upstreamCalls.includes('dmList'), false)

  // 2) send 直接走 setCurConversation + 真人打字 + Enter + 服务端 ID 回读，零 dmList 调用
  const receipt = await channel.send({ target: { kind: 'dm', conversationId: '0:1:82166024912:7497' }, content: '秒回测试' }, 'op-fast')
  assert.equal(receipt.status, 'confirmed')
  assert.equal(receipt.messageId, '801')
  assert.equal(typedText, '秒回测试')
  assert.equal(pressedEnter, true)
  assert.equal(upstreamCalls.includes('dmList'), false)

  // 3) listComments 优先命中 NetworkTap 完整结构化评论
  const cmtPage = await channel.listComments({ workId: 'w-tap', limit: 20 })
  assert.equal(cmtPage.items.length, 1)
  assert.equal(cmtPage.items[0].commentId, 'cid-tap-1')
  assert.deepEqual(cmtPage.items[0].mentionIds, ['7497'])

  // 4) listNotifications 优先命中 NetworkTap 带精确 workId/commentId 的通知
  const notices = await channel.listNotifications({ limit: 10 })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].workId, 'w-other')
  assert.equal(notices[0].commentId, 'c-other')
  assert.equal(notices[0].hasLocator, true)

  tap.stop()
})
