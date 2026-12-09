// 主动搭话：只看私聊的冷场时间（群里热闹不影响）、追问只追一次。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let createSpeakUp
let normalize
const OWNER = '10000001'

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-speak-'))
  ;({ createSpeakUp } = await import('../src/features/companion.js'))
  ;({ normalize } = await import('../src/core/config.js'))
})

function setup(hubState, speakUp = {}) {
  const pushed = []
  const cfg = normalize({ enabled: true, ownerQQ: OWNER, speakUp: { awakeFrom: 0, awakeTo: 24, minIntervalMinutes: 5, maxIntervalMinutes: 5, ...speakUp } })
  const hub = { ...hubState, pushToSession: async (chat, content) => { pushed.push({ chat, text: content[0].text }); return true } }
  const s = createSpeakUp({ getConfig: () => cfg, hub, log: { info() {} } })
  return { s, pushed }
}
const fireDue = async (s) => {
  const st = s.state()
  st.nextAt = Date.now() - 1
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(process.env.AURABOT_DATA_DIR, 'speakup.json'), JSON.stringify(st))
}
const min = 60_000

test('默认打开，只找主人私聊', () => {
  const c = normalize({}).speakUp
  assert.equal(c.enabled, true)
  assert.equal(c.nudge, true)
})

test('群里一直很热闹也不妨碍她私聊找你', async () => {
  const { s, pushed } = setup({ lastOwnerChatAt: Date.now() - 120 * min, lastChatAt: Date.now(), lastBotToOwner: { at: Date.now() - 120 * min, text: '晚安' } })
  await s.tick() // 第一次只排时间
  await fireDue(s)
  await s.tick()
  assert.equal(pushed.length, 1)
  assert.equal(pushed[0].chat.chatId, 'private:' + OWNER)
  assert.match(pushed[0].text, /由头/)
})

test('没真说出口就不占今天的次数，也不消耗由头', async () => {
  const granted = []
  const cfg = normalize({ enabled: true, ownerQQ: OWNER, speakUp: { awakeFrom: 0, awakeTo: 24, minIntervalMinutes: 5, maxIntervalMinutes: 5 } })
  const hub = { lastOwnerChatAt: Date.now() - 120 * min, lastChatAt: 0, lastBotToOwner: { at: 0, text: '' }, pushToSession: async () => false }
  const s = createSpeakUp({ getConfig: () => cfg, hub, log: { info() {} }, shareProvider: (mode) => { granted.push(mode); return mode === 'reserve' ? '刚学到的一件事' : '' } })
  await s.tick()
  const before = s.state().count
  await fireDue(s)
  await s.tick()
  assert.deepEqual(granted, ['reserve', 'release'], '没说成，由头只是退回去')
  assert.equal(s.state().count, before, '没占今天的次数')
})

test('由头只来自真实素材，不再让她现编', async () => {
  const { s, pushed } = setup({ lastOwnerChatAt: Date.now() - 120 * min, lastChatAt: 0, lastBotToOwner: { at: Date.now() - 120 * min, text: '晚安' } })
  await s.tick()
  await fireDue(s)
  await s.tick()
  assert.equal(pushed.length, 1)
  assert.doesNotMatch(pushed[0].text, /编也行/)
  assert.match(pushed[0].text, /没有真事就别硬编/)
})

test('真发出去了才记一次数、由头才算用过', async () => {
  const granted = []
  const cfg = normalize({ enabled: true, ownerQQ: OWNER, speakUp: { awakeFrom: 0, awakeTo: 24, minIntervalMinutes: 5, maxIntervalMinutes: 5 } })
  const hub = { lastOwnerChatAt: Date.now() - 120 * min, lastChatAt: 0, lastBotToOwner: { at: 0, text: '' }, pushToSession: async () => undefined }
  const s = createSpeakUp({ getConfig: () => cfg, hub, log: { info() {} }, shareProvider: (mode) => { granted.push(mode); return mode === 'reserve' ? '刚学到的一件事' : '' } })
  await s.tick()
  const before = s.state().count
  await fireDue(s)
  await s.tick()
  assert.equal(s.state().count, before, '还没发出去就不算')
  assert.deepEqual(granted, ['reserve'])
  assert.equal(s.noteDelivered('private:someone-else'), false, '别的聊天不算这次搭话')
  assert.equal(s.noteDelivered('private:' + OWNER), true)
  assert.equal(s.state().count, before + 1)
  assert.deepEqual(granted, ['reserve', 'commit'])
})

test('她问了一句你没回：追问一次，不会反复追', async () => {
  const realRandom = Math.random
  Math.random = () => 0.1
  try {
    const asked = { at: Date.now() - 20 * min, text: '你今天去哪玩了？' }
    const { s, pushed } = setup({ lastOwnerChatAt: Date.now() - 25 * min, lastChatAt: 0, lastBotToOwner: asked }, { idleMinutes: 600 })
    await s.tick()
    await s.tick()
    assert.equal(pushed.length, 1)
    assert.match(pushed[0].text, /追一句/)
  } finally {
    Math.random = realRandom
  }
})

test('她最后一句不是问题，就不追问', async () => {
  const { s, pushed } = setup({ lastOwnerChatAt: Date.now() - 25 * min, lastChatAt: 0, lastBotToOwner: { at: Date.now() - 20 * min, text: '好哦' } }, { idleMinutes: 600 })
  await s.tick()
  assert.equal(pushed.length, 0)
})
