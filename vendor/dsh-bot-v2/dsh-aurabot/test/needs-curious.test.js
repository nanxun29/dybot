// 生理需求 + 不懂就问：时间结算、睡着不回、概率触发、先查再问。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let N
let C
let needsModule
let curiousModule

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-needs-'))
  N = await import('../src/features/needs.js')
  C = await import('../src/features/curious.js')
  needsModule = (await import('../src/modules/needs/index.js')).default
  curiousModule = (await import('../src/modules/curious/index.js')).default
})

const HOUR = 3_600_000
// 2026-10-31 15:00 本地时间，测跨夜用
const afternoon = new Date(2026, 9, 31, 15, 0, 0).getTime()
const night = new Date(2026, 9, 31, 2, 0, 0).getTime()
const noon = new Date(2026, 9, 31, 12, 0, 0).getTime()

test('需求：关着几小时也会饿，最多补 96 小时', () => {
  const cfg = { hungerRate: 4, thirstRate: 5, fatigueRate: 2.5, sleepinessRate: 3, autoEnabled: false }
  // 只用白天 6 小时：夜里困意会乘 1.6，不适合算定值
  const s = N.settle(N.defaultState(noon), noon + 6 * HOUR, cfg)
  assert.equal(s.hunger, 44) // 20 + 4*6
  assert.equal(s.thirst, 55) // 25 + 5*6
  assert.equal(s.sleepiness, 48) // 30 + 3*6
  const capped = N.settle(N.defaultState(afternoon), afternoon + 500 * HOUR, { ...cfg, autoEnabled: false })
  assert.equal(capped.hunger, 100)
})

test('需求：夜里困到一定程度会自己睡，睡到起床点就醒', () => {
  const cfg = { sleepFrom: 1, sleepTo: 9, sleepHours: 7, autoEnabled: true, autoSleepAt: 88, sleepinessRate: 3 }
  const start = { ...N.defaultState(night), sleepiness: 75, at: night }
  const slept = N.settle(start, night + 2 * HOUR, cfg)
  assert.equal(slept.asleep, true, '夜里困了会睡')
  assert.ok(slept.sleepUntil > night)
  const awake = N.settle(slept, slept.sleepUntil + HOUR, cfg)
  assert.equal(awake.asleep, false, '到点会醒')
  assert.ok(awake.sleepiness < 40)
})

test('需求：到极限会自己吃饭/喝水，且不会连着做两次', () => {
  const cfg = { autoEnabled: true, autoEatAt: 85, autoDrinkAt: 85, autoRestAt: 80 }
  const state = { ...N.defaultState(afternoon), hunger: 90, thirst: 92, fatigue: 10 }
  const { state: eaten, acted } = N.autoAct(state, afternoon, cfg)
  assert.deepEqual(acted, ['eat', 'drink'])
  assert.ok(eaten.hunger < 90 && eaten.thirst < 92)
  const again = N.autoAct({ ...eaten, hunger: 99, thirst: 99 }, afternoon + 60_000, cfg)
  assert.deepEqual(again.acted, [], '刚吃过不会立刻再吃')
})

test('需求：睡着时上下文说她睡了，醒着只在聊到相关话题时说话', () => {
  const cfg = { noticeAt: 65, urgentAt: 85 }
  const asleep = { ...N.defaultState(afternoon), asleep: true, sleepUntil: Date.now() + HOUR }
  assert.match(N.contextFor(asleep, '', cfg), /在睡觉/)
  const awake = { ...N.defaultState(afternoon), hunger: 70 }
  assert.equal(N.contextFor(awake, '今天好热', cfg), '', '没聊到就不占上下文')
  assert.match(N.contextFor(awake, '你吃饭了吗', cfg), /有点饿/)
  const urgent = { ...N.defaultState(afternoon), hunger: 90 }
  assert.match(N.contextFor(urgent, '在吗', cfg), /到极限/)
})

test('需求：睡着时被叫到只应一句，不应就不会继续聊', () => {
  const line = N.sleepReply({ random: () => 0 })
  assert.match(line, /睡觉|困|明天/)
  assert.equal(N.sleepReply({ sleepReplyText: '我睡了', random: () => 0.9 }), '我睡了', '固定文案优先')
})

test('不懂就问：切出可能是新东西的词，跳过口头语', () => {
  const words = C.candidatesFor('你玩过那个叫 EmptyEpsilon 的太空船模拟吗，感觉很冷门')
  assert.ok(words.includes('emptyepsilon'))
  assert.ok(words.some((w) => w.includes('太空船')))
  const greeting = C.candidatesFor('在吗')
  assert.deepEqual(greeting, [], '寒暄里没有值得问的东西')
})

test('不懂就问：刚说过的词不算新，招呼不触发', () => {
  assert.equal(C.notWorthAsking('早上好'), true)
  assert.equal(C.notWorthAsking('嗯嗯'), true)
  assert.equal(C.notWorthAsking('你知道蒸汽波是什么风格吗'), false)
  const text = '我最近在听蒸汽波'
  const word = C.pickUnknown(text, { known: new Set(['蒸汽波']) })
  assert.notEqual(word, '蒸汽波')
  assert.ok(C.pickUnknown(text, { known: [] }).length > 0)
})

test('不懂就问：概率和冷却都管着', () => {
  assert.equal(C.shouldAsk({ chance: 1, cooldownOk: true, random: () => 0.5 }), true)
  assert.equal(C.shouldAsk({ chance: 1, cooldownOk: false, random: () => 0 }), false, '冷却没过就不问')
  assert.equal(C.shouldAsk({ chance: 0, cooldownOk: true, random: () => 0 }), false)
  assert.match(C.hintFor('蒸汽波', 'ask'), /直接问/)
  assert.match(C.hintFor('蒸汽波', 'guess'), /猜/)
})

// ---------------- 模块行为 ----------------

function stubApi(overrides = {}) {
  const calls = { sent: [], events: [], contexts: [], routes: new Map(), asked: [], settings: overrides.settings || {} }
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-needs-mod-'))
  const api = {
    id: overrides.id || 'needs',
    config: () => ({ enabled: true, ownerName: '主人', ownerQQ: '10001', speakUp: { awakeFrom: 0, awakeTo: 24 } }),
    settings: () => ({ ...(overrides.id === 'curious' ? curiousModule.defaults : needsModule.defaults), ...calls.settings }),
    dataDir: (...parts) => join(dir, ...parts),
    log: { info() {}, warn() {}, debug() {}, error() {} },
    lazy: () => calls.memory || null,
    core: { hub: { lastTextOf: () => calls.lastText || '', chatLogOf: () => calls.chatLog || [] }, http: { query: () => ({}) } },
    sendText: async (chatId, text) => calls.sent.push({ chatId, text }),
    context: (fn) => calls.contexts.push(fn),
    tool: () => {},
    rule: () => {},
    command: (c) => calls.commands ||= [], 
    every: () => {},
    route: (path, fn) => calls.routes.set(path, fn),
    on: (name, fn) => calls.events.push({ name, fn }),
    isOwner: (id) => String(id) === '10001',
  }
  return { api, calls }
}

test('模块 needs：睡着时私聊只应一句并接管，第二次冷却内不再说话', () => {
  const { api, calls } = stubApi({ settings: { sleepReplyCooldownMin: 30 } })
  const mod = needsModule.setup(api)
  // 直接把她弄睡着
  mod.state().asleep = true
  mod.state().sleepUntil = Date.now() + 3 * HOUR
  const handler = calls.events.find((e) => e.name === 'message').fn
  assert.equal(handler({ kind: 'private', chatId: 'private:10001', userId: '10001', text: '在吗' }), true)
  assert.equal(calls.sent.length, 1)
  assert.equal(handler({ kind: 'private', chatId: 'private:10001', userId: '10001', text: '醒醒' }), true)
  assert.equal(calls.sent.length, 1, '冷却内不再回')
  // 主人用 /需求 醒 叫醒
  mod.wake()
  assert.equal(mod.sleeping(), false)
  assert.equal(handler({ kind: 'private', chatId: 'private:10001', userId: '10001', text: '在吗' }), false)
})

test('模块 needs：群里没人叫她时不会被睡眠拦下', () => {
  const { api, calls } = stubApi()
  const mod = needsModule.setup(api)
  mod.state().asleep = true
  mod.state().sleepUntil = Date.now() + HOUR
  const handler = calls.events.find((e) => e.name === 'message').fn
  assert.equal(handler({ kind: 'group', chatId: 'group:777', userId: '2', text: '今天好热' }), false)
  assert.equal(handler({ kind: 'group', chatId: 'group:777', userId: '2', text: '大肥鱼呢', mentioned: false }), true)
})

test('模块 curious：同一个聊天触发一次后有冷却；刚说过的词不会装不懂', () => {
  const { api, calls } = stubApi({ id: 'curious', settings: { chance: 1, cooldownMin: 8, contextCheck: true } })
  curiousModule.setup(api)
  calls.chatLog = [{ who: 'x', text: '随便聊聊' }]
  calls.lastText = '你最近听蒸汽波吗'
  const line = calls.contexts[0]({ chat: { kind: 'private', chatId: 'private:10001' }, sessionId: 's1' })
  assert.match(line, /没把握/)
  assert.equal(calls.contexts[0]({ chat: { kind: 'private', chatId: 'private:10001' }, sessionId: 's1' }), '', '冷却内不再触发')
  // 群里默认不问
  calls.settings.onlyPrivate = true
  assert.equal(calls.contexts[0]({ chat: { kind: 'group', chatId: 'group:777' }, sessionId: 's2' }), '')
})
