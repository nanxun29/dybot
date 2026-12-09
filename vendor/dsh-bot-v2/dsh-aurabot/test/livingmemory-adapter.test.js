import { test } from 'node:test'
import assert from 'node:assert/strict'
import adapter from '../src/modules/livingmemory/index.js'

function harness({ enabled = true, kind = 'private', userId = '123' } = {}) {
  const registered = []
  const calls = []
  const memory = {
    add: (input) => { calls.push(['add', input]); return { ok: true, id: 'm-1' } },
    recall: (query, options) => { calls.push(['recall', query, options]); return [{ it: { id: 'm-1', text: '阿花喜欢猫', at: Date.now() }, score: 1 }] },
    forget: (id, chat, reason) => { calls.push(['forget', id, chat, reason]); return id === 'm-1' ? { ok: true, forgotten: id, archived: true } : { ok: false, code: 'NOT_VISIBLE' } },
  }
  const api = {
    tool: (builder) => registered.push(builder),
    use: () => memory,
    config: () => ({ memory: { enabled } }),
    isOwner: (id) => id === '123',
  }
  adapter.setup(api)
  const chat = { kind, userId, chatId: `${kind}:${userId}` }
  const tools = registered.flatMap((builder) => builder({ chat }))
  return { calls, chat, tools }
}

test('exposes LivingMemory-compatible tool names and writes through scoped Aurabot memory', async () => {
  const { calls, chat, tools } = harness()
  assert.deepEqual(tools.map((tool) => tool.name), ['memorize_long_term_memory', 'recall_long_term_memory', 'read_long_term_memory', 'forget_long_term_memory'])
  const result = await tools[0].execute({
    memory: '阿花喜欢猫', topics: ['宠物'], key_facts: ['阿花', '阿花'], sentiment: 'positive', importance: 4,
  })
  assert.equal(result.memorized, true)
  assert.deepEqual(calls[0][1], {
    text: '阿花喜欢猫', tags: ['宠物', '阿花', 'sentiment:positive'], keyFacts: ['阿花'], topics: ['宠物'], sentiment: 'positive', importance: 1, source: 'tool', chat,
  })
})

test('recall is bounded and carries the current chat identity into Aurabot access filtering', async () => {
  const { calls, tools } = harness()
  const result = await tools[1].execute({ query: '猫', k: 80, include_source: true })
  assert.equal(result.count, 1)
  assert.equal(result.results[0].id, 'm-1')
  assert.deepEqual(calls[0], ['recall', '猫', { about: '123', chat: { kind: 'private', userId: '123', chatId: 'private:123' }, limit: 8, effort: true }])
})

test('source reads expose only persisted quotes and forget stays within the visible chat', async () => {
  const { calls, tools } = harness()
  assert.deepEqual(tools.map((tool) => tool.name), ['memorize_long_term_memory', 'recall_long_term_memory', 'read_long_term_memory', 'forget_long_term_memory'])
  const read = await tools[2].execute({ id: 'm-1', deep: true })
  assert.equal(read.code, 'SOURCE_UNAVAILABLE')
  assert.equal(read.status, 'unsupported')
  const forgotten = await tools[3].execute({ memory_ids: ['m-1'], reason: '用户更正' })
  assert.equal(forgotten.ok, true)
  assert.deepEqual(calls.at(-1), ['forget', 'm-1', { kind: 'private', userId: '123', chatId: 'private:123' }, '用户更正'])
})

test('key facts remain structured on writes', async () => {
  const { calls, tools } = harness()
  await tools[0].execute({ memory: '阿花喜欢猫', topics: ['宠物'], key_facts: ['偏好:猫'], sentiment: 'positive' })
  assert.deepEqual(calls[0][1].keyFacts, ['偏好:猫'])
  assert.deepEqual(calls[0][1].topics, ['宠物'])
})

test('forget is owner-only, bounded, and rejects guessed ids', async () => {
  const outsider = harness({ userId: '456' })
  assert.deepEqual(await outsider.tools[3].execute({ memory_ids: ['m-1'] }), { ok: false, forgotten: false, code: 'OWNER_ONLY' })
  const owner = harness()
  assert.equal((await owner.tools[3].execute({ memory_ids: ['guess'] })).ok, false)
  assert.equal((await owner.tools[3].execute({ memory_ids: ['m-1', 'm-2', 'm-3', 'm-4'] })).code, 'INVALID_MEMORY_IDS')
})

test('does not register recall/write tools when memory is disabled or chat is system context', () => {
  assert.deepEqual(harness({ enabled: false }).tools, [])
  assert.deepEqual(harness({ kind: 'system' }).tools, [])
})
