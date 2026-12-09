// 自主：看法与议程的纯函数。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseOpinions, parseIntents, mergeOpinions, mergeIntents, agencyContext } from '../src/features/agency.js'

test('看法：同一话题只留一条，改口时记下旧说法', () => {
  const a = mergeOpinions([], [{ topic: '熬夜', stance: '偶尔熬一次没事', why: '第二天能补回来' }], 1000)
  const b = mergeOpinions(a, [{ topic: '熬夜', stance: '还是别熬了', why: '连着熬三天真的废' }], 2000)
  assert.equal(b.length, 1)
  assert.equal(b[0].stance, '还是别熬了')
  assert.equal(b[0].was, '偶尔熬一次没事')
  assert.equal(b[0].revisedAt, 2000)
})

test('看法：同话题同说法只是又确认一次，不算改口', () => {
  const a = mergeOpinions([], [{ topic: '白米饭', stance: '白米饭最好吃' }], 1000)
  const b = mergeOpinions(a, [{ topic: '白米饭', stance: '白米饭最好吃' }], 5000)
  assert.equal(b.length, 1)
  assert.equal(b[0].revisedAt, undefined)
  assert.equal(b[0].at, 5000)
})

test('议程：去重、有 id、超量挤掉最老的', () => {
  let list = mergeIntents([], [{ text: '问他剧看到哪了', kind: 'ask' }], 1000, 2)
  assert.ok(list[0].id)
  list = mergeIntents(list, [{ text: '问他剧看到哪了', kind: 'ask' }], 2000, 2)
  assert.equal(list.length, 1, '同一件事不重复攒')
  list = mergeIntents(list, [{ text: 'B' }, { text: 'C' }], 3000, 2)
  assert.deepEqual(list.map((x) => x.text), ['B', 'C'])
})

test('解析：模型乱输出时一条都不收，不硬编', () => {
  assert.deepEqual(parseOpinions('我看这事挺复杂'), [])
  assert.deepEqual(parseOpinions('[{"topic":"熬夜","stance":"别熬"}]').length, 1)
  assert.deepEqual(parseIntents('{"intents":[]}'), [])
  assert.deepEqual(parseIntents('[{"text":"问他吃药没","kind":"ask"}]')[0].kind, 'ask')
})

test('上下文：带看法和自己攒的那件事，且不许说「我之前记过」', () => {
  const line = agencyContext({
    opinions: [{ topic: '熬夜', stance: '别熬', why: '连着熬三天真的废', at: 1 }],
    intents: [{ text: '问他剧看到哪了', kind: 'ask', id: 'x', at: 1 }],
  })
  assert.match(line, /你对「熬夜」的看法/)
  assert.match(line, /问他剧看到哪了/)
  assert.match(line, /别提「我之前记过」/)
})

test('上下文：什么都没有就不注入', () => {
  assert.equal(agencyContext({ opinions: [], intents: [] }), '')
})
