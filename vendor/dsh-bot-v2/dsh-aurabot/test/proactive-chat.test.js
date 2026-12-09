import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import proactiveChat, { parseChatIds, isQuietHour, canNudge, canUseProactiveWindow } from '../src/modules/proactive-chat/index.js'
import { localDate } from '../src/modules/virtual-life/schedule.js'

test('主动消息会话白名单只接受精确私聊/群聊数字 ID', () => {
  assert.deepEqual([...parseChatIds('private:123\ngroup:456, system:abc private:bad')], ['private:123', 'group:456'])
})

test('免打扰时段支持跨午夜区间', () => {
  assert.equal(isQuietHour(23, '23-8'), true)
  assert.equal(isQuietHour(3, '23-8'), true)
  assert.equal(isQuietHour(12, '23-8'), false)
})

test('日程窗口限制每日额度且每个窗口每天最多执行一次', () => {
  const cfg = { idleMinutes: 1, maxPerDay: 3, maxUnanswered: 2 }
  const now = Date.parse('2026-10-30T12:03:00Z')
  const record = { lastActive: now - 60_000, chat: { kind: 'private' }, day: '2026-10-30', count: 0 }
  const window = { id: 'lunch', date: '2026-10-30', budget: 1 }
  assert.equal(canNudge(record, now, cfg, { day: window.date, dailyBudget: window.budget }), true)
  assert.equal(canNudge({ ...record, count: 1 }, now, cfg, { day: window.date, dailyBudget: window.budget }), false)
  assert.equal(canUseProactiveWindow(record, window), true)
  assert.equal(canUseProactiveWindow({ ...record, windowDate: window.date, sentWindowIds: ['lunch'] }, window), false)
  assert.equal(canUseProactiveWindow({ ...record, windowDate: '2026-10-29', sentWindowIds: ['lunch'] }, window), true)
})

test('主动日程按虚拟人生窗口发送、未回复暂停、收到新消息恢复且重启不重复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-proactive-window-'))
  const id = 'private:42', date = localDate(new Date(), 'UTC')
  let window = { id: 'lunch', date, at: '12:00', intent: '问候', budget: 2 }
  const settings = { enabled: true, sessionIds: id, idleMinutes: 0, intervalMinutes: 720, maxPerDay: 2, maxUnanswered: 1, quietHours: '', useVirtualLifeWindows: true, prompt: 'say hi' }
  const listeners = [], sends = []
  const start = () => proactiveChat.setup({
    settings: () => settings,
    dataDir: (...parts) => join(dir, ...parts),
    core: { hub: { sessions: () => ({ [id]: true }), pushToSession: async () => { sends.push(id); for (const fn of listeners) fn({ chatId: id, kind: 'out' }) } } },
    use: (module) => module === 'virtual-life' ? { proactiveWindow: () => window } : null,
    on: (_event, fn) => listeners.push(fn), every() {}, command() {}, route() {}, log: { warn() {} },
  })
  try {
    const first = start()
    for (const fn of listeners) fn({ chatId: id, kind: 'in', timestamp: Date.now() - 60_001, chat: { kind: 'private', chatId: id } })
    await first.tick()
    assert.equal(sends.length, 1)
    const saved = Object.values(first.state())[0]
    assert.equal(saved.count, 1)
    assert.deepEqual(saved.sentWindowIds, ['lunch'])
    await first.tick()
    assert.equal(sends.length, 1, '同一窗口在一次会话中只发送一次')

    window = { ...window, id: 'afternoon' }
    await first.tick()
    assert.equal(sends.length, 1, '达到未回复上限后暂停主动消息')
    for (const fn of listeners) fn({ chatId: id, kind: 'in', timestamp: Date.now(), chat: { kind: 'private', chatId: id } })
    await first.tick()
    assert.equal(sends.length, 2, '收到对方新消息后恢复')

    const restarted = start()
    await restarted.tick()
    assert.equal(sends.length, 2, '重启后已发送窗口保持去重')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('仅满足静默时间、每日额度和未回复上限时触发', () => {
  const cfg = { idleMinutes: 30, maxPerDay: 2, maxUnanswered: 2 }
  const record = { lastActive: 1000, nextAt: 0, chat: { kind: 'private' }, day: new Date(31 * 60_000 + 1000).toDateString(), count: 1, unanswered: 1 }
  assert.equal(canNudge(record, 20 * 60_000, cfg), false)
  assert.equal(canNudge(record, 32 * 60_000, cfg), true)
  assert.equal(canNudge({ ...record, unanswered: 2 }, 32 * 60_000, cfg), false)
  assert.equal(canNudge({ ...record, count: 2 }, 32 * 60_000, cfg), false)
})
