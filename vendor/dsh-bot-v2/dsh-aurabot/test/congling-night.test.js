import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONGLING_NIGHT_DEFAULTS, CONGLING_NIGHT_SETTINGS, setupConglingNight, sleepStageAt } from '../src/modules/congling/night.js'
import needsModule from '../src/modules/needs/index.js'

function harness({ now = Date.parse('2026-11-03T23:00:00+08:00'), needsState, hits = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-congling-night-'))
  const calls = { events: [], contexts: [], commands: [], timers: [], asks: [], writes: [], recalls: [] }
  let clock = now
  const needs = {
    state: () => needsState,
    refresh: () => needsState,
    sleeping: () => Boolean(needsState?.asleep && clock < needsState.sleepUntil),
    wake: () => { needsState.asleep = false; needsState.sleepUntil = 0; return needsState },
  }
  const memory = {
    recall: (...args) => { calls.recalls.push(args); return hits },
    add: async input => { calls.writes.push(input); return { ok: true } },
  }
  const api = {
    settings: () => ({ ...CONGLING_NIGHT_DEFAULTS, minDreamSleepMinutes: 1 }),
    dataDir: (...parts) => join(dir, ...parts),
    lazy: id => id === 'needs' ? needs : memory,
    log: { warn() {} },
    on: (name, fn) => calls.events.push({ name, fn }),
    context: fn => calls.contexts.push(fn),
    command: command => calls.commands.push(command),
    every: (_ms, fn) => calls.timers.push(fn),
    ask: async input => { calls.asks.push(input); return '梦里，窗边的潮汐把旧灯塔变成一艘船。' },
  }
  const module = setupConglingNight(api, { now: () => clock })
  return {
    api, calls, dir, module, needs, setNow: value => { clock = value },
    close: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const chat = { chatId: 'private:10001', kind: 'private', userId: '10001' }
const ownHit = { it: { text: '喜欢海边的灯塔', chatId: chat.chatId, scope: { kind: 'legacy-conversation', chatId: chat.chatId } } }
const foreignHit = { it: { text: 'SECRET_OTHER_CHAT', chatId: 'group:999', scope: { kind: 'legacy-conversation', chatId: 'group:999' } } }

test('exports stable settings and maps stage progression across cycles', () => {
  assert.equal(CONGLING_NIGHT_DEFAULTS.timezone, 'Asia/Shanghai')
  assert.ok(CONGLING_NIGHT_SETTINGS.some(item => item.key === 'dreamsEnabled'))
  const start = Date.parse('2026-11-03T23:00:00+08:00')
  const end = Date.parse('2026-11-04T07:00:00+08:00')
  assert.equal(sleepStageAt(start, end, start + 60_000).key, 'n1')
  assert.equal(sleepStageAt(start, end, start + 100 * 60_000).cycle, 2)
  assert.equal(sleepStageAt(start, end, end, {}), null)
})

test('dreams are attributed to the prior night and never mix chat memories', async t => {
  const sleepAt = Date.parse('2026-11-03T23:00:00+08:00')
  const wakeAt = Date.parse('2026-11-04T06:00:00+08:00')
  const h = harness({ now: sleepAt, needsState: { asleep: true, at: sleepAt, sleepUntil: wakeAt, history: [{ action: 'sleep', at: sleepAt }] }, hits: [ownHit, foreignHit] })
  t.after(h.close)
  await h.calls.events.find(event => event.name === 'activity').fn({ kind: 'in', chatId: chat.chatId, userId: chat.userId })
  h.setNow(wakeAt + 1)
  h.needs.state().asleep = false
  await h.calls.events.find(event => event.name === 'activity').fn({ kind: 'in', chatId: chat.chatId, userId: chat.userId })
  const saved = JSON.parse(readFileSync(join(h.dir, 'congling-night.json'), 'utf8'))
  assert.equal(saved.dreams[chat.chatId][0].nightKey, '2026-11-03')
  assert.equal(h.calls.writes[0].chat.chatId, chat.chatId)
  assert.match(h.calls.writes[0].text, /梦境：/)
  assert.ok(!h.calls.asks[0].text.includes('SECRET_OTHER_CHAT'))
  assert.equal(h.module.dreams('group:999').length, 0)
})

test('natural wake is noticed by the existing needs timer state and completes one dream', async t => {
  const sleepAt = Date.parse('2026-11-03T23:00:00+08:00')
  const wakeAt = sleepAt + 3 * 60 * 60_000
  const h = harness({ now: sleepAt, needsState: { asleep: true, at: sleepAt, sleepUntil: wakeAt, history: [{ action: 'sleep', at: sleepAt }] }, hits: [ownHit] })
  t.after(h.close)
  await h.calls.events.find(event => event.name === 'activity').fn({ kind: 'in', chatId: chat.chatId, userId: chat.userId })
  h.setNow(wakeAt + 1)
  h.needs.state().asleep = false
  await h.calls.timers[0]()
  assert.equal(h.calls.writes.length, 1)
  await h.calls.timers[0]()
  assert.equal(h.calls.writes.length, 1, '同一觉只存一次')
})

test('sleep suppression remains owned by needs while Congling adds no competing message hook', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-needs-suppress-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const events = [], sent = []
  const needsApi = {
    id: 'needs', config: () => ({ enabled: true, ownerQQ: '10001' }),
    settings: () => ({ ...needsModule.defaults, enabled: true }),
    dataDir: (...parts) => join(dir, ...parts), lazy: () => null,
    log: { info() {}, warn() {}, debug() {}, error() {} },
    core: { hub: { lastTextOf: () => '', chatLogOf: () => [] }, http: { query: () => ({}) } },
    sendText: async (...args) => sent.push(args), context() {}, tool() {}, rule() {}, command() {}, every() {}, route() {},
    on: (name, fn) => events.push({ name, fn }),
  }
  const needs = needsModule.setup(needsApi)
  needs.state().asleep = true
  needs.state().sleepUntil = Date.now() + 60 * 60_000
  assert.equal(events.find(event => event.name === 'message').fn({ kind: 'private', chatId: 'private:1', userId: '1', text: '在吗' }), true)
  assert.equal(sent.length, 1)

  const h = harness({ needsState: { asleep: true, at: Date.now(), sleepUntil: Date.now() + 60 * 60_000 } })
  t.after(h.close)
  assert.equal(h.calls.events.some(event => event.name === 'message'), false)
})

test('manual wake through needs is reflected without registering a second sleep handler', async t => {
  const sleepAt = Date.parse('2026-11-03T23:00:00+08:00')
  const h = harness({ now: sleepAt, needsState: { asleep: true, at: sleepAt, sleepUntil: sleepAt + 7 * 60 * 60_000, history: [{ action: 'sleep', at: sleepAt }] }, hits: [ownHit] })
  t.after(h.close)
  await h.calls.events.find(event => event.name === 'activity').fn({ kind: 'in', chatId: chat.chatId, userId: chat.userId })
  h.setNow(sleepAt + 90 * 60_000)
  h.needs.wake()
  await h.module.sync(chat)
  assert.equal(h.calls.writes.length, 1)
  assert.equal(h.calls.events.some(event => event.name === 'message'), false, '睡眠拦截仍由 needs 负责')
})
