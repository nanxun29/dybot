import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createFullUpstreamRuntime, type FullUpstreamRuntime } from '../../src/channel/upstream/runtime.ts'
import { createUpstreamChannel } from '../../src/channel/upstream/channel.ts'
import type { FullBridge } from '../../src/channel/upstream/bridge-runtime.ts'
import type { Page } from 'playwright-core'

const vendor = fileURLToPath(new URL('../../vendor/', import.meta.url))
test('完整快照保留全部上游文件，内容与锁定清单一致', () => {
  const lock = JSON.parse(readFileSync(join(vendor, 'upstreams.lock.json'), 'utf8'))
  let files = 0
  for (const upstream of lock.upstreams) for (const item of upstream.files) {
    const bytes = readFileSync(join(vendor, upstream.directory, item.path))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256, `${upstream.directory}/${item.path}`)
    files++
  }
  assert.equal(files, 1007)
})

test('完整原服务方法未删减，Owner 写操作在调用任何桥命令前被拒绝，关闭幂等', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dybot-upstream-unit-'))
  let closes = 0, requests = 0
  const bridge: FullBridge = { commands: ['ping'], methods: [],
    request: async () => { requests++; return {ok:true,result:{}} },
    page: async () => { throw Error('No page should be requested') },
    close: async () => { closes++ },
  }
  const runtime = await createFullUpstreamRuntime({ role:'owner', endpoint:'http://unused', directory, bridge })
  try {
    assert.deepEqual(runtime.methods, Object.keys(runtime.original.rawService).filter(key => typeof runtime.original.rawService[key] === 'function').sort())
    for (const method of ['dmSend','commentReply','commentDelete','like','favorite','notifyReply','smsCode']) {
      await assert.rejects(runtime.invoke(method,{confirm:true}), (error: Error & {code?:string}) => error.code === 'E_OWNER_READONLY')
    }
    assert.equal(requests,0)
    await Promise.all([runtime.close(),runtime.close()])
    assert.equal(closes,1)
    await assert.rejects(runtime.invoke('status'),/disposed/)
  } finally { await runtime.close(); rmSync(directory,{recursive:true,force:true}) }
})

test('createUpstreamChannel：归顶虚拟列表、唯一名称映射、E_UNVERIFIED 仍凭平台服务端 ID 确认发送', async () => {
  const calls: string[] = []
  let scrolledTop = false
  let verifyAttempts = 0
  let dmSendOutcome: Record<string, unknown> = { ok: false, code: 'E_UNVERIFIED' }

  const makePage = (role: string): Page => ({
    url: () => (role === 'dm' ? 'https://www.douyin.com/chat' : 'https://www.douyin.com/?recommend=1'),
    goto: async () => null,
    keyboard: { insertText: async () => {}, press: async () => {} },
    mouse: { click: async () => {} },
    evaluate: async (expr: string) => {
      if (expr.includes('conversationConversationListwrapper')) {
        scrolledTop = true
        return JSON.stringify({ ok: true, scrolled: false, prevScrollTop: 0 })
      }
      if (expr.includes('conversations_loading')) {
        return JSON.stringify({ ok: true, items: [{ conversationId: '0:1:82166024912:7497', name: '南浔', isGroup: false }] })
      }
      if (expr.includes('nativeId')) {
        return JSON.stringify({
          ok: true,
          items: [
            { nativeId: '0:1:82166024912:7497', name: ' 南浔 ', isGroup: false },
            { nativeId: '0:1:111:7497', name: '重名', isGroup: false },
            { nativeId: '0:1:222:7497', name: '重名', isGroup: false },
          ],
        })
      }
      if (expr.includes('clickPoint')) {
        return JSON.stringify({ ok: true, clickPoint: { x: 10, y: 10 } })
      }
      if (expr.includes('renderedConversationId') && expr.includes('title')) {
        return JSON.stringify({ ok: true, conversationId: '0:1:82166024912:7497', renderedConversationId: '0:1:82166024912:7497', title: '南浔' })
      }
      if (expr.includes('input_not_empty')) {
        return JSON.stringify({ ok: true, tag: 'DIV' })
      }
      if (expr.includes('curLoginUserInfo')) {
        return JSON.stringify({ ok: true, uid: '7497', conversationId: '0:1:82166024912:7497', renderedConversationId: '0:1:82166024912:7497', ids: ['100'] })
      }
      if (expr.includes('previous.has(id)')) {
        verifyAttempts += 1
        if (verifyAttempts >= 2) return JSON.stringify({ ok: true, verified: true, messageId: '999001' })
        return JSON.stringify({ ok: true, verified: false })
      }
      if (expr.includes('data-message-server-id') && expr.includes('mediaKind')) {
        return JSON.stringify({ ok: true, count: 1, items: [{ seq: '100', senderId: '82166024912', text: '测试001', at: '2026-12-09T01:00:00.000Z' }] })
      }
      return JSON.stringify({ ok: true })
    },
  } as unknown as Page)

  const pages = { main: makePage('main'), notify: makePage('notify'), dm: makePage('dm') }
  const fakeUpstream: FullUpstreamRuntime = {
    bridge: { request: async () => ({ ok: true }), page: async (r) => pages[r], methods: [], commands: ['list'], close: async () => {} },
    original: {},
    methods: ['dmList', 'dmRead', 'dmSend'],
    async invoke(method) {
      calls.push(method)
      if (method === 'dmList') {
        return { ok: true, items: [{ id: 'dmc_owner', name: '南浔' }, { id: 'dmc_dup1', name: '重名' }, { id: 'dmc_dup2', name: '重名' }] }
      }
      if (method === 'dmRead') return { ok: true, items: [] }
      if (method === 'dmSend') return dmSendOutcome
      return { ok: true }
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
  })

  const convs = await channel.listConversations()
  assert.equal(scrolledTop, true)
  // 重名会话绝不猜测，仅保留唯一匹配的「南浔」
  assert.deepEqual(convs, [{ conversationId: '0:1:82166024912:7497', name: '南浔', isGroup: false }])

  const msgs = await channel.readMessages({ conversationId: '0:1:82166024912:7497' })
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0].seq, '100')
  assert.ok(calls.includes('dmRead'))

  // 上游内部旧回读返回 E_UNVERIFIED，但原生服务端 ID 轮询确认 → confirmed
  const receipt = await channel.send({ target: { kind: 'dm', conversationId: '0:1:82166024912:7497' }, content: '你好' }, 'op-1')
  assert.equal(receipt.status, 'confirmed')
  assert.equal(receipt.messageId, '999001')

  // 前置明确未发送失败码 → failed（不误标 uncertain）
  dmSendOutcome = { ok: false, code: 'E_NOT_FOUND' }
  const failed = await channel.send({ target: { kind: 'dm', conversationId: '0:1:82166024912:7497' }, content: '你好2' }, 'op-2')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.code, 'E_NOT_FOUND')
})

test('createUpstreamChannel：listConversations 5s 短缓存防并发重复抓取，listNotifications 自动切轻量页并触发 hover 展开', async () => {
  let clock = 10_000
  let dmListCalls = 0
  let notifyListCalls = 0
  let notifyHoverCalls = 0
  const notifyGotos: string[] = []
  let notifyUrl = 'https://www.douyin.com/?recommend=1'

  const makePage = (role: string): Page => ({
    url: () => (role === 'dm' ? 'https://www.douyin.com/chat' : role === 'notify' ? notifyUrl : 'https://www.douyin.com/user/self'),
    goto: async (url: string) => {
      if (role === 'notify') {
        notifyGotos.push(url)
        notifyUrl = url
      }
      return null
    },
    keyboard: { insertText: async () => {}, press: async () => {} },
    mouse: { click: async () => {} },
    evaluate: async (expr: string) => {
      if (expr.includes('onMouseEnter')) {
        notifyHoverCalls += 1
        return JSON.stringify({ ok: true, triggered: 2, open: true })
      }
      if (expr.includes('conversationConversationListwrapper')) {
        return JSON.stringify({ ok: true, scrolled: false, prevScrollTop: 0 })
      }
      if (expr.includes('conversations_loading')) {
        return JSON.stringify({ ok: true, items: [{ conversationId: '0:1:82166024912:7497', name: '南浔', isGroup: false }] })
      }
      if (expr.includes('nativeId')) {
        return JSON.stringify({ ok: true, items: [{ nativeId: '0:1:82166024912:7497', name: '南浔', isGroup: false }] })
      }
      return JSON.stringify({ ok: true })
    },
  } as unknown as Page)

  const pages = { main: makePage('main'), notify: makePage('notify'), dm: makePage('dm') }
  const fakeUpstream: FullUpstreamRuntime = {
    bridge: { request: async () => ({ ok: true }), page: async (r) => pages[r], methods: [], commands: ['list'], close: async () => {} },
    original: {},
    methods: ['dmList', 'notifyList'],
    async invoke(method) {
      if (method === 'dmList') {
        dmListCalls += 1
        return { ok: true, items: [{ id: 'dmc_owner', name: '南浔' }] }
      }
      if (method === 'notifyList') {
        notifyListCalls += 1
        // 首次模拟页面失活返回 E_SELECTOR_MISS，验证重载恢复后二次成功
        if (notifyListCalls === 1) return { ok: false, code: 'E_SELECTOR_MISS' }
        return { ok: true, items: [{ type: 'mention', actor: '南浔', text: '@西街长安 你好' }] }
      }
      return { ok: true }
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
    now: () => clock,
  })

  // 连续两次 listConversations（DM + 群聊 watcher 同 tick）命中 5s 缓存，只调 1 次上游 dmList
  const first = await channel.listConversations({ limit: 30 })
  const second = await channel.listConversations({ limit: 20 })
  assert.equal(first.length, 1)
  assert.equal(second.length, 1)
  assert.equal(dmListCalls, 1)

  // 超过 5s TTL 后重新抓取
  clock += 5_100
  await channel.listConversations({ limit: 30 })
  assert.equal(dmListCalls, 2)

  // listNotifications：从 /?recommend=1 切到 /user/self、触发 React hover、并在 E_SELECTOR_MISS 后重载恢复
  const notices = await channel.listNotifications({ limit: 10 })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].kind, 'mention')
  assert.equal(notifyListCalls, 2)
  assert.equal(notifyHoverCalls, 2)
  assert.deepEqual(notifyGotos, ['https://www.douyin.com/user/self', 'https://www.douyin.com/user/self'])
})
