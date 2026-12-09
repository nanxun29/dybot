import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/store/db.ts'
import { createMemoryStore, decayFactor, readableScopes, tokenize, writeScope } from '../../src/agent/memory.ts'
import { buildPersonaPrompt, createPersonaStore } from '../../src/agent/persona.ts'

const DAY = 86_400_000

function mem() {
  const db = openDb(':memory:')
  return { db, store: createMemoryStore(db) }
}

test('分词：中文 bigram + 英文词', () => {
  const t = tokenize('他在做 DeepSeek 的抖音分身')
  assert.ok(t.includes('抖音'))
  assert.ok(t.includes('deepseek'))
  assert.ok(t.includes('分身'))
})

test('同一 scope 文本相同 → 更新而非重复入库', () => {
  const { store } = mem()
  const a = store.remember({ scope: 'dm:u1', kind: 'fact', text: '他喜欢猫', importance: 0.5 })
  const b = store.remember({ scope: 'dm:u1', kind: 'fact', text: '他喜欢猫', importance: 0.9 })
  assert.equal(a.isNew, true)
  assert.equal(b.isNew, false)
  assert.equal(b.item.importance, 0.9)
  assert.equal(store.list('dm:u1').length, 1)

  // 换 scope 就是另一条记忆
  const c = store.remember({ scope: 'dm:u2', kind: 'fact', text: '他喜欢猫' })
  assert.equal(c.isNew, true)
})

test('检索按 BM25 相关性排序，且只落在允许的 scope 内', () => {
  const { store } = mem()
  store.remember({ scope: 'dm:u1', kind: 'fact', text: '他养了一只叫豆豆的猫', importance: 0.6 })
  store.remember({ scope: 'dm:u1', kind: 'fact', text: '他在做抖音视频理解', importance: 0.6 })
  store.remember({ scope: 'dm:u2', kind: 'fact', text: '他也在做抖音视频理解', importance: 0.9 })

  const r = store.recall({ query: '猫 豆豆', scopes: readableScopes({ kind: 'dm', contactUid: 'u1' }), now: DAY })
  assert.ok(r.length >= 1)
  assert.match(r[0]!.text, /豆豆/)
  assert.ok(r.every((i) => i.scope === 'dm:u1' || i.scope === 'public'), '不能读到别人的私信记忆')

  const r2 = store.recall({ query: '视频理解', scopes: readableScopes({ kind: 'comment' }), now: DAY })
  assert.equal(r2.length, 0, '公开评论会话读不到私信记忆')
})

test('遗忘曲线：越旧分数越低', () => {
  const { db, store } = mem()
  const now = 100 * DAY
  store.remember({ scope: 'dm:u1', kind: 'fact', text: '周末喜欢去爬山', importance: 0.6, now: now - 90 * DAY })
  store.remember({ scope: 'dm:u1', kind: 'fact', text: '爬山要带登山杖', importance: 0.6, now: now - 1 * DAY })

  const r = store.recall({ query: '爬山', scopes: ['dm:u1'], now, halfLifeDays: 30 })
  assert.equal(r.length, 2)
  const fresh = r.find((i) => i.text.includes('登山杖'))!
  const stale = r.find((i) => i.text.includes('周末喜欢'))!
  assert.ok(fresh.score > stale.score)
  assert.ok(stale.decay < fresh.decay)
  assert.ok(decayFactor(30 * DAY, 30) < 0.51)
})

test('重要性下限与过期过滤', () => {
  const { store } = mem()
  store.remember({ scope: 'public', kind: 'fact', text: '低价值噪音', importance: 0.1 })
  store.remember({ scope: 'public', kind: 'fact', text: '重要事实', importance: 0.9 })
  store.remember({ scope: 'public', kind: 'fact', text: '过期事实', importance: 0.9, expiresAt: 50 })

  const r = store.recall({ query: '事实', scopes: ['public'], importanceFloor: 0.5, now: 100 })
  assert.deepEqual(
    r.map((i) => i.text),
    ['重要事实'],
  )
})

test('遗忘单条与按 id 取回', () => {
  const { store } = mem()
  const { item } = store.remember({ scope: 'public', kind: 'fact', text: '可删除' })
  assert.ok(store.get(item.id))
  assert.equal(store.forget(item.id), true)
  assert.equal(store.get(item.id), undefined)
})

test('scope 规则：私信/群/评论/主人四类互不越权', () => {
  assert.deepEqual(readableScopes({ kind: 'comment' }), ['public'])
  assert.deepEqual(readableScopes({ kind: 'group', groupId: 'g1' }), ['group:g1', 'public'])
  assert.deepEqual(readableScopes({ kind: 'dm', contactUid: 'u1' }), ['dm:u1', 'public'])
  assert.deepEqual(readableScopes({ kind: 'dm', contactUid: 'owner1', isOwnerContact: true }), ['dm:owner1', 'public', 'owner'])
  assert.deepEqual(readableScopes({ kind: 'owner' }), ['*'])

  assert.equal(writeScope({ kind: 'group', groupId: 'g1' }), 'group:g1')
  assert.equal(writeScope({ kind: 'comment' }), 'public')
})

test('人格：版本递增、可回滚、Prompt 必含 AI 身份声明', () => {
  const db = openDb(':memory:')
  const store = createPersonaStore(db)

  const v1 = store.save({ name: '小汐', identity: '抖音上的AI分身', traits: ['话少'], style: '短句' }, 'main', 1)
  const v2 = store.save({ name: '小汐', identity: '抖音上的AI分身', traits: ['话少', '爱反问'], style: '短句+偶尔吐槽' }, 'main', 2)

  assert.equal(v1.version, 1)
  assert.equal(v2.version, 2)
  assert.deepEqual(store.versions('main'), [2, 1])

  const active = store.active('main')!
  assert.equal(active.version, 2)
  const prompt = buildPersonaPrompt(active)
  assert.match(prompt, /AI 分身/)
  assert.match(prompt, /不冒充真人/)
  assert.match(prompt, /爱反问/)
  assert.match(prompt, /v2/)

  const rolled = store.rollback('main', 1)!
  assert.equal(rolled.version, 1)
  assert.equal(store.active('main')!.version, 1)
})
