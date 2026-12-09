import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/store/db.ts'
import { affinityLabel, createMoodStore, createRelationshipStore } from '../../src/agent/relationship.ts'

const DAY = 86_400_000

test('关系：关闭时读写都是中性，不留暗桩', () => {
  const db = openDb(':memory:')
  const store = createRelationshipStore(db, { enabled: () => false })
  assert.equal(store.get('u1'), undefined)
  assert.equal(store.interact('u1', 0.1), undefined)
  const rows = db.prepare('SELECT COUNT(*) AS c FROM relationship').get() as { c: number }
  assert.equal(Number(rows.c), 0)
})

test('关系：互动累积、上限 1、标签随值变化', () => {
  let clock = 1000
  const db = openDb(':memory:')
  const store = createRelationshipStore(db, { enabled: () => true, now: () => clock })

  let r = store.interact('u1', 0.1)!
  assert.equal(r.interactions, 1)
  assert.ok(Math.abs(r.affinity - 0.6) < 1e-9)

  for (let i = 0; i < 20; i += 1) r = store.interact('u1', 0.1)!
  assert.equal(r.affinity, 1)
  assert.equal(r.label, '亲近')
  assert.equal(affinityLabel(0.3), '陌生')
})

test('关系：长期不互动会向 0.5 回归', () => {
  let clock = 0
  const db = openDb(':memory:')
  const store = createRelationshipStore(db, { enabled: () => true, now: () => clock, halfLifeDays: 30 })
  store.interact('u1', 0.4) // 0.9
  clock = 30 * DAY
  const r = store.get('u1')!
  assert.ok(r.affinity < 0.9)
  assert.ok(Math.abs(r.affinity - 0.7) < 0.01, `30 天应回到约 0.7，实际 ${r.affinity}`)
})

test('情绪：关闭时恒中性且 describe 为空串', () => {
  const db = openDb(':memory:')
  const mood = createMoodStore(db, { enabled: () => false })
  assert.equal(mood.current().label, 'neutral')
  assert.equal(mood.nudge(1).label, 'neutral')
  assert.equal(mood.describe(), '')
})

test('情绪：正向累加、随时间衰减、标签正确', () => {
  let clock = 0
  const db = openDb(':memory:')
  const mood = createMoodStore(db, { enabled: () => true, now: () => clock, halfLifeHours: 6 })

  const m1 = mood.nudge(0.6)
  assert.equal(m1.label, 'excited')
  assert.match(mood.describe(), /兴奋/)

  clock = 6 * 3_600_000
  const m2 = mood.current()
  assert.ok(m2.value < 0.35, `6 小时后应衰减到 0.3 左右，实际 ${m2.value}`)

  clock = 48 * 3_600_000
  assert.equal(mood.current().label, 'neutral', '两天后必须回到中性')
  assert.equal(mood.describe(), '')
})

test('情绪：负向不会跌破 -1', () => {
  let clock = 0
  const db = openDb(':memory:')
  const mood = createMoodStore(db, { enabled: () => true, now: () => clock, halfLifeHours: 6 })
  let v = 0
  for (let i = 0; i < 10; i += 1) v = mood.nudge(-0.5).value
  assert.equal(v, -1)
  assert.equal(mood.current().label, 'annoyed')
})
