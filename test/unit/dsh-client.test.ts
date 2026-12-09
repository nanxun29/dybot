import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext, Script } from 'node:vm'
import { EventEmitter } from 'node:events'
import { openDb } from '../../src/store/db.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { createRoutes, toServerRoutes } from '../../src/web/routes.ts'
import { decideTrigger } from '../../src/policy/trigger.ts'
import { OwnerCreatorWatcher } from '../../src/runtime/watchers.ts'
import { createAgentTools } from '../../src/agent/tools.ts'
import { createMemoryStore } from '../../src/agent/memory.ts'
import { createPersonaStore } from '../../src/agent/persona.ts'
import { createMockChannel } from '../../src/channel/mock-adapter.ts'

const ROOT = join(import.meta.dirname, '..', '..')

test('package.json 声明合法的 DSH web client 入口与打包清单', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>
  assert.equal(pkg.name, 'dsh-aurabot-douyin')
  const exportsField = pkg.exports as Record<string, string>
  assert.equal(exportsField['./client'], './client/client.js')
  const dsh = pkg.dsh as { client?: { platform?: string; inject?: string[]; external?: string[] } }
  assert.equal(dsh.client?.platform, 'web')
  assert.deepEqual(dsh.client?.inject, ['slots'])
  assert.deepEqual(dsh.client?.external, ['react'])
  const files = pkg.files as string[]
  assert.ok(files.includes('client'))
})

test('client/client.js 在 DSH ModuleLoader 中正确注册侧边栏与主面板 slots', () => {
  const source = readFileSync(join(ROOT, 'client/client.js'), 'utf8')
  assert.doesNotThrow(() => new Script(source))

  let loaded: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | undefined
  runInNewContext(source, {
    window: {
      __ModuleLoader__: {
        load(entry: typeof loaded) {
          loaded = entry
        },
      },
    },
  })
  assert.ok(loaded, 'client.js 应调用 window.__ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-aurabot-douyin')

  const reactStub = {
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: (v: unknown) => [typeof v === 'function' ? (v as () => unknown)() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn: unknown) => fn,
    useMemo: (fn: () => unknown) => fn(),
    useRef: (v: unknown) => ({ current: v }),
  }

  const mod = loaded.factory((id: string) => {
    if (id === 'react') return reactStub
    throw new Error(`unexpected require: ${id}`)
  })
  assert.deepEqual(Array.from(mod.inject as string[]), ['slots'])
  assert.equal(typeof mod.apply, 'function')

  const registered: Array<{ spec: Record<string, unknown>; component: unknown }> = []
  const slotsStub = {
    inject(_name: string, fn: () => unknown) {
      return fn()
    },
    register(spec: Record<string, unknown>, component: unknown) {
      registered.push({ spec, component })
    },
  }
  ;(mod.apply as (ctx: { get(k: string): unknown }) => void)({
    get: (k: string) => (k === 'slots' ? slotsStub : undefined),
  })

  const mainSlot = registered.find((r) => r.spec.name === 'main')
  const sideSlot = registered.find((r) => r.spec.name === 'sidebar.panellist')
  assert.ok(mainSlot, '应注册 main slot')
  assert.equal(mainSlot.spec.key, 'douyin')
  assert.ok(sideSlot, '应注册 sidebar.panellist slot')
  assert.equal(sideSlot.spec.id, 'douyin')
  assert.equal((sideSlot.spec.label as () => string)(), '抖音分身')

  const iconEl = (sideSlot.component as (props: { size: number }) => { type: string; props: { width: number } })({ size: 20 })
  assert.equal(iconEl.type, 'svg')
  assert.equal(iconEl.props.width, 20)
})

function mockHttp(method: string, url: string, headers: Record<string, string> = {}) {
  const req = Object.assign(new EventEmitter(), {
    method,
    url,
    headers,
    resume() {},
    async *[Symbol.asyncIterator]() {},
  })
  let status = 0
  let body = ''
  const res = {
    headersSent: false,
    setHeader() {},
    writeHead(code: number) {
      status = code
      this.headersSent = true
    },
    end(chunk?: string) {
      if (chunk) body += chunk
    },
  }
  return { req, res, result: () => ({ status, body }) }
}

test('toServerRoutes 混合鉴权：DSH 活 Peer 免密、无 Peer 强制 required、外部令牌严格校验、/console 保持 anonymous', async () => {
  const db = openDb(':memory:')
  try {
    const cfg = structuredClone(DEFAULT_CONFIG)
    const routes = createRoutes({
      db,
      getConfig: () => cfg,
      adminToken: () => 'secret-admin-token',
    })
    const serverRoutes = toServerRoutes(routes)
    const dashRoute = serverRoutes.find((r) => r.path === '/api/douyin/dashboard')!
    const consoleRoute = serverRoutes.find((r) => r.path === '/console')!
    assert.ok(dashRoute && consoleRoute)
    assert.equal(consoleRoute.auth, 'anonymous')
    assert.equal(typeof dashRoute.auth, 'function')

    const authFn = dashRoute.auth as (r: { headers?: Record<string, string>; url?: URL }) => string
    // 1) 无显式令牌 → 交由 DSH required 鉴权
    assert.equal(authFn({ headers: {}, url: new URL('http://localhost/api/douyin/dashboard') }), 'required')
    // 2) 带显式 x-dybo-token → anonymous（转业务 guard 校验 DYBO_ADMIN_TOKEN）
    assert.equal(authFn({ headers: { 'x-dybo-token': 'any' }, url: new URL('http://localhost/api/douyin/dashboard') }), 'anonymous')
    assert.equal(authFn({ headers: {}, url: new URL('http://localhost/api/douyin/dashboard?token=any') }), 'anonymous')

    // 3) DSH 已认证 peer（无 x-dybo-token）→ 放行 200
    const m1 = mockHttp('GET', '/api/douyin/dashboard')
    await dashRoute.handler(m1.req as never, m1.res as never, { id: 'dsh-peer-1' })
    assert.equal(m1.result().status, 200)

    // 4) 无 peer 且无 token → 401
    const m2 = mockHttp('GET', '/api/douyin/dashboard')
    await dashRoute.handler(m2.req as never, m2.res as never, undefined)
    assert.equal(m2.result().status, 401)

    // 5) 错误 x-dybo-token（无 peer）→ 401
    const m3 = mockHttp('GET', '/api/douyin/dashboard', { 'x-dybo-token': 'wrong-token' })
    await dashRoute.handler(m3.req as never, m3.res as never, undefined)
    assert.equal(m3.result().status, 401)

    // 6) 正确 x-dybo-token（无 peer）→ 200
    const m4 = mockHttp('GET', '/api/douyin/dashboard', { 'x-dybo-token': 'secret-admin-token' })
    await dashRoute.handler(m4.req as never, m4.res as never, undefined)
    assert.equal(m4.result().status, 200)

    // 7) /console 无 token 无 peer → 200
    const m5 = mockHttp('GET', '/console')
    await consoleRoute.handler(m5.req as never, m5.res as never, undefined)
    assert.equal(m5.result().status, 200)
  } finally {
    db.close()
  }
})

test('私信与群聊显式 listMode（whitelist / blacklist / all）切换且保留双名单不互相覆盖', () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.runtime.mode = 'approval'
  cfg.accounts.owner.uid = '100'
  cfg.accounts.avatar.uid = '200'
  cfg.features.privateMessage.enabled = true
  cfg.features.privateMessage.allowStrangers = true
  cfg.features.privateMessage.whitelist = ['301']
  cfg.features.privateMessage.blacklist = ['302']

  // 1) whitelist 模式：仅 301 通过，303 拒绝；空白名单时全拒绝
  cfg.features.privateMessage.listMode = 'whitelist'
  assert.equal(validateConfig(cfg).ok, true)
  const dm = (uid: string) => ({ id: `e-${uid}`, type: 'dm.received' as const, receivedBy: 'avatar' as const, sendAs: 'avatar' as const, actorId: uid, text: 'hi', at: 1, confidence: 'high' as const, source: 'poll' as const })
  assert.equal(decideTrigger(dm('301'), cfg).allow, true)
  assert.equal(decideTrigger(dm('303'), cfg).allow, false)
  const emptyWhite = structuredClone(cfg)
  emptyWhite.features.privateMessage.whitelist = []
  assert.equal(decideTrigger(dm('301'), emptyWhite).allow, false)

  // 2) blacklist 模式：即使 whitelist 有 301，依然放行 303，只拦 302
  cfg.features.privateMessage.listMode = 'blacklist'
  assert.equal(decideTrigger(dm('303'), cfg).allow, true)
  assert.equal(decideTrigger(dm('302'), cfg).allow, false)

  // 3) all 模式：302 也放行
  cfg.features.privateMessage.listMode = 'all'
  assert.equal(decideTrigger(dm('302'), cfg).allow, true)

  // 4) 群聊同等行为
  cfg.features.group.enabled = true
  cfg.features.group.mentionOnly = false
  cfg.features.group.whitelist = ['g1']
  cfg.features.group.blacklist = ['g2']
  const grp = (gid: string) => ({ id: `g-${gid}`, type: 'group.received' as const, receivedBy: 'avatar' as const, sendAs: 'avatar' as const, actorId: '303', groupId: gid, text: 'hi', at: 1, confidence: 'high' as const, source: 'poll' as const })
  cfg.features.group.listMode = 'whitelist'
  assert.equal(decideTrigger(grp('g1'), cfg).allow, true)
  assert.equal(decideTrigger(grp('g3'), cfg).allow, false)
  cfg.features.group.listMode = 'blacklist'
  assert.equal(decideTrigger(grp('g3'), cfg).allow, true)
  assert.equal(decideTrigger(grp('g2'), cfg).allow, false)
  cfg.features.group.listMode = 'all'
  assert.equal(decideTrigger(grp('g2'), cfg).allow, true)
})

test('blockOwnerComments 双层屏蔽大号评论（含 @ 小号），skipOwnerReplied 跳过大号已回复楼', async () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.runtime.mode = 'approval'
  cfg.accounts.owner.uid = '82166024912'
  cfg.accounts.avatar.uid = '7497125513350530106'
  cfg.features.creatorWatch.enabled = true
  cfg.features.creatorWatch.workIds = ['w1']
  cfg.features.creatorWatch.blockOwnerComments = true
  cfg.features.creatorWatch.skipOwnerReplied = true
  cfg.features.creatorWatch.skipAvatarReplied = true

  // decideTrigger 层直接拦截大号 @ 小号
  const ownerAtEvent = {
    id: 'evt-owner-at',
    type: 'comment.created' as const,
    receivedBy: 'owner' as const,
    sendAs: 'avatar' as const,
    actorId: '82166024912',
    workId: 'w1',
    workAuthorId: '82166024912',
    commentId: 'c1',
    text: '@西街长安 帮我看下',
    mentionedUserIds: ['7497125513350530106'],
    at: 1000,
    confidence: 'high' as const,
    source: 'poll' as const,
  }
  const decision = decideTrigger(ownerAtEvent, cfg)
  assert.equal(decision.allow, false)
  assert.equal(decision.reason, 'owner_comment_blocked')

  // OwnerCreatorWatcher 轮询层同时跳过：大号 @ 评论、内联已回楼、readThread 查出大号已回楼、仅放行未回楼
  const fakeChannel = {
    ...createMockChannel({ role: 'owner' }),
    async listComments() {
      return {
        workId: 'w1',
        hasMore: false,
        items: [
          { commentId: 'c-owner', authorId: '82166024912', text: '@西街长安 你好', mentionIds: ['7497125513350530106'] },
          { commentId: 'c-inline-replied', authorId: '999', text: '问一下', repliedAuthorIds: ['82166024912'] },
          { commentId: 'c-thread-replied', authorId: '998', text: '再问一下', replyCount: 1 },
          { commentId: 'c-fresh', authorId: '997', text: '全新提问', replyCount: 0 },
        ],
      }
    },
    async readThread({ commentId }: { workId: string; commentId: string }) {
      if (commentId === 'c-thread-replied') {
        return [{ commentId: 'r1', authorId: '82166024912', text: '我回过了' }]
      }
      return []
    },
  }
  const watcher = new OwnerCreatorWatcher(
    fakeChannel,
    { ownerUid: '82166024912', avatarUid: '7497125513350530106' },
    () => ['w1'],
    undefined,
    { creatorConfig: () => cfg.features.creatorWatch },
  )
  const obs = await watcher.poll()
  assert.deepEqual(obs.map((o) => o.commentId), ['c-fresh'])
})

test('聊天生成记忆/人格工具权限边界 + 人格版本回滚 API + client.js 无 features.dm 残留', async () => {
  const db = openDb(':memory:')
  try {
    const memory = createMemoryStore(db)
    const persona = createPersonaStore(db)
    const cfg = structuredClone(DEFAULT_CONFIG)
    cfg.accounts.owner.uid = '82166024912'
    cfg.accounts.avatar.uid = '7497125513350530106'
    cfg.memory.enabled = true
    cfg.memory.automaticExtraction = true
    cfg.policy.allowOwnerChatPersona = false

    const channel = createMockChannel({ role: 'avatar' })
    // 开关关闭时：主人私信也拿不到 douyin_save_persona
    const toolsOff = createAgentTools({
      channel,
      memory,
      persona,
      getConfig: () => cfg,
      actor: () => ({ surface: 'dm', contactUid: '82166024912' }),
    })
    assert.equal(toolsOff.some((t) => t.name === 'douyin_save_persona'), false)

    // 开关开启后：陌生人/群聊拿不到，仅主人私信拿得到并能写入新版本
    cfg.policy.allowOwnerChatPersona = true
    const strangerTools = createAgentTools({
      channel,
      memory,
      persona,
      getConfig: () => cfg,
      actor: () => ({ surface: 'dm', contactUid: '99999' }),
    })
    assert.equal(strangerTools.some((t) => t.name === 'douyin_save_persona'), false)

    const groupTools = createAgentTools({
      channel,
      memory,
      persona,
      getConfig: () => cfg,
      actor: () => ({ surface: 'group', contactUid: '82166024912', groupId: 'g1' }),
    })
    assert.equal(groupTools.some((t) => t.name === 'douyin_save_persona'), false)

    const ownerTools = createAgentTools({
      channel,
      memory,
      persona,
      getConfig: () => cfg,
      actor: () => ({ surface: 'dm', contactUid: '82166024912' }),
    })
    const savePersonaTool = ownerTools.find((t) => t.name === 'douyin_save_persona')!
    const rememberTool = ownerTools.find((t) => t.name === 'douyin_remember')!
    assert.ok(savePersonaTool && rememberTool)

    const p1 = (await savePersonaTool.handler({ name: '长安', identity: '测试分身 v1', traits: ['简洁'] })) as { saved: boolean; version: number }
    assert.equal(p1.saved, true)
    assert.equal(p1.version, 1)
    const p2 = (await savePersonaTool.handler({ name: '长安2', identity: '测试分身 v2' })) as { saved: boolean; version: number }
    assert.equal(p2.version, 2)

    const mRes = (await rememberTool.handler({ kind: 'preference', text: '主人喜欢简短回复', importance: 0.8 })) as { saved: boolean; scope: string }
    assert.equal(mRes.saved, true)
    assert.equal(mRes.scope, 'dm:82166024912')

    // POST /api/douyin/persona 支持 rollbackVersion 回滚
    const routes = createRoutes({ db, getConfig: () => cfg })
    const postPersona = routes.find((r) => r.method === 'POST' && r.path === '/api/douyin/persona')!
    const rb = await postPersona.handler({ body: { rollbackVersion: 1 } })
    assert.equal(rb.status, 200)
    assert.equal(persona.active()?.version, 1)

    // client.js 静态回归：无 features.dm. 错误路径，包含全部 6 项可视化开关绑定
    const clientSource = readFileSync(join(ROOT, 'client/client.js'), 'utf8')
    assert.equal(clientSource.includes('features.dm.'), false)
    for (const key of [
      'features.privateMessage.listMode',
      'features.group.listMode',
      'features.group.mentionOnly',
      'features.creatorWatch.blockOwnerComments',
      'features.creatorWatch.skipOwnerReplied',
      'policy.allowOwnerChatPersona',
      'anyoneMentionsOwner',
    ]) {
      assert.ok(clientSource.includes(key), `client.js 缺少可视化开关字段：${key}`)
    }
  } finally {
    db.close()
  }
})
