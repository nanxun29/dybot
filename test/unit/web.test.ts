import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/store/db.ts'
import { createRoutes } from '../../src/web/routes.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { appendEvent, createTask, logAudit, recordSend } from '../../src/store/repos.ts'
import { createPersonaStore } from '../../src/agent/persona.ts'
import { createMemoryStore } from '../../src/agent/memory.ts'

function setup() {
  const db = openDb(':memory:')
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.accounts.owner.uid = '1001'
  cfg.accounts.avatar.uid = '2002'
  let saved = cfg
  const routes = createRoutes({
    db,
    getConfig: () => saved,
    setConfig: (next) => {
      if (!next.runtime.mode) return { ok: false, errors: [{ path: 'runtime.mode', message: 'missing' }] }
      saved = next
      return { ok: true, errors: [] }
    },
    capabilities: [{ id: 'dm.read', support: '已实现' }],
    now: () => 10_000,
  })
  const call = async (method: string, path: string, req: { query?: Record<string, string>; body?: unknown } = {}) => {
    const r = routes.find((x) => x.method === method && x.path === path)
    assert.ok(r, `路由不存在：${method} ${path}`)
    return r!.handler(req)
  }
  return { db, routes, call, get cfg() { return saved } }
}

test('Dashboard：统计真实来自数据库，不是写死的 0', async () => {
  const { db, call } = setup()
  const event = {
    id: 'e1',
    type: 'dm.received' as const,
    at: 9000,
    receivedBy: 'avatar' as const,
    sendAs: 'avatar' as const,
    actorId: '9009',
    source: 'ws' as const,
    confidence: 'high' as const,
    conversationId: 'c1',
  }
  appendEvent(db, event)
  createTask(db, { eventId: 'e1', sessionKey: 's1', intent: 'reply', mode: 'auto', now: 9000 })
  logAudit(db, { at: 9000, eventId: 'e1', stage: 'trigger', decision: 'allow:reply' })
  recordSend(db, {
    operationId: 'op1',
    eventId: 'e1',
    target: { kind: 'dm', conversationId: 'c1' },
    receipt: { status: 'confirmed', messageId: 'm1', at: 9000 },
  })

  const res = await call('GET', '/api/douyin/dashboard')
  assert.equal(res.status, 200)
  const body = res.body as Record<string, unknown>
  assert.equal(body.events24h, 1)
  assert.equal(body.sends24h, 1)
  assert.equal(body.tasksQueued, 1)
  assert.equal((body.accounts as { owner: { readOnly: boolean } }).owner.readOnly, true)
  assert.equal(body.mode, 'observe')
})

test('Inbox：每条事件带审计链，能回答「为什么被忽略」', async () => {
  const { db, call } = setup()
  appendEvent(db, {
    id: 'e2',
    type: 'comment.created',
    at: 9000,
    receivedBy: 'owner',
    sendAs: 'avatar',
    actorId: '9009',
    workId: 'w1',
    source: 'notify',
    confidence: 'low',
  })
  logAudit(db, { at: 9000, eventId: 'e2', stage: 'trigger', decision: 'deny', reason: 'uncertain_target' })

  const res = await call('GET', '/api/douyin/inbox', { query: { limit: '10' } })
  const items = (res.body as { items: Array<Record<string, unknown>> }).items
  assert.equal(items.length, 1)
  const audit = items[0]?.audit as Array<Record<string, unknown>>
  assert.equal(audit[0]?.reason, 'uncertain_target')
})

test('配置写入：非法配置返回 400 且不落盘', async () => {
  const s = setup()
  const { call } = s
  const bad = structuredClone(DEFAULT_CONFIG)
  // @ts-expect-error 故意非法
  bad.runtime.mode = 'turbo'
  const res = await call('PUT', '/api/douyin/config', { body: bad })
  assert.equal(res.status, 400)
  assert.equal(s.cfg.runtime.mode, 'observe', '旧配置必须保留')

  const good = structuredClone(DEFAULT_CONFIG)
  good.runtime.mode = 'draft'
  const okRes = await call('PUT', '/api/douyin/config', { body: good })
  assert.equal(okRes.status, 200)
  assert.equal(s.cfg.runtime.mode, 'draft')
})

test('人格：读回带 Prompt，写入递增版本', async () => {
  const { db, call } = setup()
  const empty = await call('GET', '/api/douyin/persona')
  assert.equal((empty.body as { prompt: string | null }).prompt, null)

  const created = await call('POST', '/api/douyin/persona', {
    body: { name: '小汐', identity: '抖音上的 AI 分身', traits: ['话少'] },
  })
  assert.equal(created.status, 200)
  assert.equal((created.body as { version: number }).version, 1)

  const read = await call('GET', '/api/douyin/persona')
  const body = read.body as { prompt: string; versions: number[] }
  assert.match(body.prompt, /AI 分身/)
  assert.deepEqual(body.versions, [1])
  assert.ok(db)
})

test('记忆：按 scope 列表、按查询检索、可删除', async () => {
  const { db, call } = setup()
  const store = createMemoryStore(db)
  const a = store.remember({ scope: 'dm:9009', kind: 'fact', text: '用户养了一只猫', importance: 0.7, now: 1 })
  store.remember({ scope: 'dm:9009', kind: 'fact', text: '用户喜欢爬山', importance: 0.6, now: 1 })

  const list = await call('GET', '/api/douyin/memory', { query: { scope: 'dm:9009' } })
  assert.equal((list.body as { items: unknown[] }).items.length, 2)

  const search = await call('GET', '/api/douyin/memory', { query: { scope: 'dm:9009', q: '猫' } })
  const hits = (search.body as { items: Array<{ text: string }> }).items
  assert.equal(hits[0]?.text, '用户养了一只猫')

  const del = await call('DELETE', '/api/douyin/memory', { query: { id: a.item.id } })
  assert.equal((del.body as { deleted: boolean }).deleted, true)

  const missing = await call('DELETE', '/api/douyin/memory', { query: {} })
  assert.equal(missing.status, 400)
})

test('能力清单：把 Capability Registry 原样暴露给 UI', async () => {
  const { call } = setup()
  const res = await call('GET', '/api/douyin/capabilities')
  const items = (res.body as { items: Array<{ id: string; support: string }> }).items
  assert.equal(items[0]?.id, 'dm.read')
  assert.equal(items[0]?.support, '已实现')
})

test('人格与记忆的写接口不越过校验：缺字段直接 400', async () => {
  const { call } = setup()
  assert.equal((await call('POST', '/api/douyin/persona', { body: { name: '只有名字' } })).status, 400)
})
