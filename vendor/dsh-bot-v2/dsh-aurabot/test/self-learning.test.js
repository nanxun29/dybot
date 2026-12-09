import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import selfLearning from '../src/modules/self-learning/index.js'
import { createMemoryStore } from '../src/features/memory.js'
import { contextFor, decideReview, isCommandText, isTargetAllowed, parseLearningResult, reviewItems } from '../src/modules/self-learning/learning.js'

test('self-learning panel script parses in the module wrapper', () => {
  const source = readFileSync(new URL('../src/modules/self-learning/panel.js', import.meta.url), 'utf8')
  assert.doesNotThrow(() => new Function(source))
})

test('self-learning: parses bounded, deduplicated model suggestions', () => {
  const result = parseLearningResult('```json\n{"styles":["  喜欢用短句表达  ","喜欢用短句表达","x"],"jargon":[{"term":"稳了","meaning":"表示事情已经有把握"},{"term":"","meaning":"忽略"}]}\n```')
  assert.deepEqual(result, { styles: ['喜欢用短句表达'], jargon: [{ term: '稳了', meaning: '表示事情已经有把握' }], exemplars: [], persona: [], relations: [] })
  assert.deepEqual(parseLearningResult('not json'), { styles: [], jargon: [], exemplars: [], persona: [], relations: [] })
})

test('self-learning: all review categories are bounded and relation notes stay out of shared context', () => {
  const parsed = parseLearningResult(JSON.stringify({
    styles: ['语气轻松'], jargon: [{ term: '好耶', meaning: '表达开心' }],
    exemplars: [{ user: '今天有空吗', bot: '有呀', note: '日常邀约' }],
    persona: ['回答保持简洁'], relations: [{ user: '小林', impression: '常主动分享兴趣', evidence: '多次分享电影' }],
  }))
  const items = reviewItems(parsed, () => 'abcd1234', 100)
  assert.deepEqual(items.map((item) => item.kind), ['style', 'jargon', 'exemplar', 'persona', 'relation'])
  const relation = items.find((item) => item.kind === 'relation')
  assert.equal(decideReview(items, relation.id, 'approved'), true)
  assert.doesNotMatch(contextFor(items, '分享电影'), /常主动分享兴趣|分享电影/, 'group-shared prompt context must not reveal user-specific relationship notes')
})

test('self-learning target and command filters', () => {
  assert.equal(isCommandText('/sl status'), true)
  assert.equal(isCommandText('普通聊天 / 不以命令开头'), false)
  assert.equal(isTargetAllowed({ chatId: 'group:42', userId: 'u1' }, 'group_42', ''), true)
  assert.equal(isTargetAllowed({ chatId: 'group:42', userId: 'u1' }, 'all', '42'), false)
  assert.equal(isTargetAllowed({ chatId: 'private:u2', userId: 'u2' }, 'u1', ''), false)
})

test('self-learning: suggestions require approval and inject only matching jargon', () => {
  let nextId = 0
  const items = reviewItems({ styles: ['偏好简短直白的表达'], jargon: [{ term: '稳了', meaning: '事情有把握' }] }, () => `item-${++nextId}`, 100)
  assert.equal(contextFor(items, '今天要开会'), '')
  assert.equal(decideReview(items, 'item-1', 'approved'), true)
  assert.match(contextFor(items, '今天稳了'), /偏好简短直白的表达/)
  assert.equal(decideReview(items, 'item-1', 'rejected'), false)
})

test('traditional QQ memory search is isolated by chat and persona', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-qq-memory-'))
  const previous = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  t.after(() => { if (previous === undefined) delete process.env.AURABOT_DATA_DIR; else process.env.AURABOT_DATA_DIR = previous; rmSync(dir, { recursive: true, force: true }) })
  const cfg = { persona: { current: 'alpha' }, memory: { enabled: true, simulation: { enabled: true } } }
  const memory = createMemoryStore({ dsh: {}, getConfig: () => cfg, hub: {}, log: { info() {}, warn() {} } })
  const alpha = { kind: 'private', chatId: 'private:100', userId: '100' }
  const saved = memory.add({ text: 'blueberry lighthouse preference', gist: 'blueberry lighthouse', kind: 'fact', source: 'tool', chat: alpha, sourceRefs: [{ id: 's1', quote: 'blueberry lighthouse preference', senderId: '100' }] })
  assert.equal(memory.recall('blueberry lighthouse', { chat: alpha }).length, 1)
  assert.equal(memory.recall('blueberry lighthouse', { chat: { kind: 'group', chatId: 'group:200', groupId: '200' } }).length, 0)
  assert.deepEqual(memory.readSources(saved.id, alpha).sources.map(x => x.quote), ['blueberry lighthouse preference'])
  assert.equal(memory.forget(saved.id, { kind: 'private', chatId: 'private:other', userId: 'other' }).code, 'NOT_VISIBLE')
  cfg.persona.current = 'beta'
  assert.equal(memory.recall('blueberry lighthouse', { chat: alpha }).length, 0)
  assert.equal(memory.readSources(saved.id, alpha).code, 'NOT_VISIBLE')
  cfg.persona.current = 'alpha'
  assert.equal(memory.forget(saved.id, alpha).ok, true)
})

test('inbound samples trigger threshold learning into pending reviews per chat and persona', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-self-learning-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let persona = 'alpha'
  const callbacks = new Map(), commands = new Map(), contexts = []
  let asks = 0
  const settings = { enabled: false, captureEnabled: true, autoLearning: true, learnStyles: true, learnJargon: true, learnExemplars: true, learnPersona: true, learnRelations: true, batchSize: 2 }
  selfLearning.setup({
    dataDir: () => join(dir, 'state.json'), settings: () => settings, config: () => ({ persona: { current: persona } }),
    on: (name, fn) => callbacks.set(name, fn), command: (cmd) => commands.set(cmd.name, cmd.run),
    context: (fn) => contexts.push(fn), route() {}, later() {}, every() {}, onDispose() {}, has: () => true, isOwner: () => true,
    core: { hub: { lastTextOf: () => '这件事情很稳了' } },
    log: { debug() {} },
    ask: async () => { asks++; return '{"styles":["偏好简短直白的表达"],"jargon":[{"term":"稳了","meaning":"事情有把握"}]}' },
  })
  const inbound = callbacks.get('activity')
  await inbound({ kind: 'in', chatId: 'private:100', text: '今天想聊聊这件事情', userId: '100', chat: { kind: 'private' } })
  assert.equal(asks, 0)
  assert.match(await commands.get('sl')('status', { chatId: 'private:100', userId: '100' }), /样本 0 对/, 'disabled collection stores no sample')
  settings.enabled = true
  await inbound({ kind: 'in', chatId: 'private:100', text: '今天想聊聊这件事情', userId: '100', chat: { kind: 'private' } })
  await inbound({ kind: 'out', chatId: 'private:100', userText: '今天想聊聊这件事情', deliveredReply: '嗯嗯，你继续说' })
  assert.equal(asks, 0)
  await inbound({ kind: 'in', chatId: 'private:100', text: '这个事情真的很稳了', userId: '100', chat: { kind: 'private' } })
  await inbound({ kind: 'out', chatId: 'private:100', userText: '这个事情真的很稳了', deliveredReply: '稳了就好呀' })
  assert.equal(asks, 1, 'configured threshold starts batch analysis after completed user→bot pairs')
  const review = await commands.get('sl')('review', { chatId: 'private:100', userId: '100' })
  const id = review.match(/^([a-f0-9]{8})/m)?.[1]
  assert.ok(id, 'batch output is stored as pending proposals')
  assert.equal(contexts[0]({ chat: { chatId: 'private:100', kind: 'private' }, sessionId: 's' }), '', 'pending suggestions never enter prompt context')
  await commands.get('sl')(`approve ${id}`, { chatId: 'private:100', userId: '100' })
  const alpha = contexts[0]({ chat: { chatId: 'private:100', kind: 'private' }, sessionId: 's' })
  assert.match(alpha, /已审核/)
  assert.equal(contexts[0]({ chat: { chatId: 'private:other', kind: 'private' }, sessionId: 's' }), '')
  assert.match(await commands.get('sl')('status', { chatId: 'private:other', userId: 'other' }), /样本 0 对/)
  persona = 'beta'
  assert.equal(contexts[0]({ chat: { chatId: 'private:100', kind: 'private' }, sessionId: 's' }), '')
  assert.match(await commands.get('sl')('status', { chatId: 'private:100', userId: '100' }), /样本 0 对/)
  assert.equal(asks, 1)
})

test('self-learning routes learn, edit-review, enforce same-origin writes and inject approved context', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-self-learning-routes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const callbacks = new Map(), routes = new Map()
  let contextFn
  const settings = { enabled: true, captureEnabled: true, autoLearning: false, learnStyles: true, learnJargon: true, learnExemplars: true, learnPersona: true, learnRelations: true, batchSize: 20, maxPairs: 200, minMessageLength: 4, maxMessageLength: 500 }
  selfLearning.setup({
    dataDir: () => join(dir, 'state.json'), settings: () => settings, config: () => ({ persona: { current: 'default' } }),
    on: (name, fn) => callbacks.set(name, fn), command() {}, context: (fn) => { contextFn = fn }, route: (path, fn) => routes.set(path, fn),
    later() {}, every() {}, onDispose() {}, has: () => true, isOwner: () => true,
    core: { hub: {}, http: { body: async (req) => req.body, query: (req) => Object.fromEntries(new URL(req.url, 'http://local').searchParams) }, listModels: async () => [] },
    log: { debug() {}, warn() {} }, ask: async () => JSON.stringify({ styles: ['用简洁自然的语气'] }),
  })
  const activity = callbacks.get('activity')
  for (let i = 0; i < 5; i++) {
    const userText = `这是第${i}条用于学习的普通消息`
    await activity({ kind: 'in', chatId: 'private:learn-route', userId: 'owner', text: userText })
    await activity({ kind: 'out', chatId: 'private:learn-route', userText, deliveredReply: `对应回复${i}` })
  }
  const overview = await routes.get('/self-learning/state')({})
  const key = overview.list[0].key
  const post = (path, body, origin = 'http://local') => routes.get(path)({ method: 'POST', headers: { origin, host: 'local' }, body })
  const blocked = await post('/self-learning/learn', { key }, 'http://other')
  assert.equal(blocked.ok, false)
  const missingOrigin = await routes.get('/self-learning/learn')({ method: 'POST', headers: { host: 'local' }, body: { key } })
  assert.equal(missingOrigin.ok, true, 'same-origin clients or local proxies may omit Origin')
  const learned = await post('/self-learning/learn', { key })
  assert.equal(learned.ok, true)
  const detail = await routes.get('/self-learning/scope')({ url: `/aurabot/api/self-learning/scope?key=${key}` })
  const proposal = detail.reviews[0]
  const reviewed = await post('/self-learning/review', { key, id: proposal.id, decision: 'approved', patch: { text: '使用更简洁的句子' } })
  assert.equal(reviewed.ok, true)
  assert.match(contextFn({ chat: { chatId: 'private:learn-route', kind: 'private' }, queryText: '你好' }), /使用更简洁的句子/)
  const imported = await post('/self-learning/import', { key, items: [{ user: '导入一组完整对话样本', bot: '导入回复内容', at: Date.now() }] })
  assert.equal(imported.pairs, 1)
  const afterImport = await routes.get('/self-learning/scope')({ url: `/aurabot/api/self-learning/scope?key=${key}` })
  const importedPair = afterImport.pairs.find((pair) => pair.user === '导入一组完整对话样本')
  assert.ok(importedPair)
  assert.equal((await post('/self-learning/delete-sample', { key, id: importedPair.id })).ok, true)
  assert.equal((await post('/self-learning/clear', { key, confirm: true })).ok, true)
  assert.equal((await routes.get('/self-learning/scope')({ url: `/aurabot/api/self-learning/scope?key=${key}` })).ok, false)
})

test('self-learning migrates legacy records and protects corrupt files from overwrite', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-self-learning-migrate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'legacy.json'), chatId = 'private:legacy-secret', key = createHash('sha256').update(JSON.stringify([chatId, 'default'])).digest('hex')
  writeFileSync(file, JSON.stringify({ version: 1, scopes: { [key]: { chatId, personaId: 'default', pairs: [{ id: 'oldpair', userId: 'legacy-user', nickname: 'legacy-name', user: '旧消息样本', bot: '旧回复', at: Date.now() }], messages: [{ id: 'oldmsg', role: 'user', userId: 'legacy-user', nickname: 'legacy-name', text: '旧消息样本', at: Date.now() }], reviews: [], learnedCount: 0, usedAt: Date.now() } }, logs: [] }))
  const callbacks = new Map(), settings = { enabled: true, captureEnabled: true, autoLearning: false, maxPairs: 200, retentionDays: 30 }
  selfLearning.setup({
    dataDir: () => file, settings: () => settings, config: () => ({ persona: { current: 'default' } }),
    on: (name, fn) => callbacks.set(name, fn), command() {}, context() {}, route() {}, later() {}, every() {}, onDispose() {}, has: () => true, isOwner: () => true,
    core: { hub: {} }, log: { debug() {}, warn() {} }, ask: async () => '{}',
  })
  await callbacks.get('activity')({ kind: 'in', chatId, userId: 'new-user', text: '现在再添一条消息' })
  const migrated = readFileSync(file, 'utf8'), scope = Object.values(JSON.parse(migrated).scopes)[0]
  assert.equal(JSON.parse(migrated).version, 2)
  assert.doesNotMatch(migrated, /legacy-secret|legacy-user|legacy-name/)
  assert.equal(scope.pairs[0].id, 'oldpair')

  const corrupt = join(dir, 'corrupt.json'), original = '{broken data'
  writeFileSync(corrupt, original)
  const warning = []
  selfLearning.setup({
    dataDir: () => corrupt, settings: () => settings, config: () => ({ persona: { current: 'default' } }),
    on() {}, command() {}, context() {}, route() {}, later() {}, every() {}, onDispose() {}, has: () => true, isOwner: () => true,
    core: { hub: {} }, log: { debug() {}, warn: (message) => warning.push(message) }, ask: async () => '{}',
  })
  assert.equal(readFileSync(corrupt, 'utf8'), original)
  assert.equal(warning.length, 1)
})

test('self-learning persistence stores scoped hashes, not raw chat or sender identifiers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-self-learning-private-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'state.json'), callbacks = new Map(), routes = new Map()
  const settings = { enabled: true, captureEnabled: true, autoLearning: false, learnStyles: true, learnJargon: true, learnExemplars: true, learnPersona: true, learnRelations: true, batchSize: 20 }
  selfLearning.setup({
    dataDir: () => file, settings: () => settings, config: () => ({ persona: { current: 'default' } }),
    on: (name, fn) => callbacks.set(name, fn), command() {}, context() {}, route: (path, fn) => routes.set(path, fn),
    later() {}, every() {}, onDispose() {}, has: () => true, isOwner: () => true,
    core: { hub: {}, http: { body: async (req) => req.body, query: (req) => Object.fromEntries(new URL(req.url, 'http://local').searchParams) }, listModels: async () => [] },
    log: { debug() {}, warn() {} }, ask: async () => '{}',
  })
  const activity = callbacks.get('activity')
  await activity({ kind: 'in', chatId: 'private:chat-secret', userId: 'sender-secret', nickname: 'private nickname', text: '这是一条普通的测试消息' })
  await activity({ kind: 'out', chatId: 'private:chat-secret', userText: '这是一条普通的测试消息', deliveredReply: '收到啦' })
  settings.blacklist = 'blocked-sender'
  const blockedText = '这句黑名单内容不得写入文件'
  await activity({ kind: 'in', chatId: 'private:chat-secret', userId: 'blocked-sender', text: blockedText })
  await activity({ kind: 'out', chatId: 'private:chat-secret', userText: blockedText, deliveredReply: '收到' })
  const persisted = readFileSync(file, 'utf8'), state = JSON.parse(persisted), scope = Object.values(state.scopes)[0]
  assert.doesNotMatch(persisted, /private:chat-secret|sender-secret|private nickname|blocked-sender|这句黑名单内容不得写入文件/)
  assert.match(persisted, /chatDigest/)
  assert.equal(state.version, 2)
  assert.equal(scope.pairs.length, 1, 'blacklisted messages never become learning pairs')
  assert.ok(scope.messages.some((message) => message.filtered && message.reason === 'target-filter' && !message.text))
})
