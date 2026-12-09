import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupPrivateDiary } from '../src/modules/congling/diary.js'

test('从绫私密日记只引用真实素材且仅给主人查看', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-congling-diary-'))
  const hooks = {}, commands = []
  const api = {
    settings: () => ({ privateDiaryEnabled: true, privateDiaryTimeZone: 'Asia/Shanghai', privateDiaryLength: 120 }),
    config: () => ({ ownerQQ: 'owner' }),
    dataDir: (name) => join(dir, name),
    lazy: (id) => id === 'memory' ? { recentEvents: () => [{ id: 'evt1', text: '我和主人一起看了海边的落日' }] } : null,
    ask: async () => JSON.stringify({ title: '海边的光', text: '落日的时候，我和主人一起看了海边的光。', mood: '温柔', refs: ['evt1', 'forged'] }),
    log: { warn() {} },
    every() {}, context: (fn) => { hooks.context = fn }, command: (cmd) => commands.push(cmd),
    isOwner: (id) => String(id) === 'owner',
  }
  try {
    const diary = setupPrivateDiary(api)
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(p => [p.type, p.value]))
    const day = `${parts.year}-${parts.month}-${parts.day}`
    const result = await diary.write(day)
    assert.equal(result.ok, true)
    assert.deepEqual(result.entry.refs, ['evt1'])
    assert.match(await commands[0].run('', { kind: 'private', userId: 'other' }), /主人在私聊/)
    assert.match(await commands[0].run('', { kind: 'group', userId: 'owner' }), /主人在私聊/)
    assert.match(await commands[0].run(day, { kind: 'private', userId: 'owner' }), /海边的光/)
    assert.match(hooks.context({ chat: { kind: 'private', userId: 'owner' } }), /落日的时候/)
    assert.equal(hooks.context({ chat: { kind: 'group', userId: 'owner' } }), '')
    assert.match(await commands[0].run(`删除 ${day}`, { kind: 'private', userId: 'owner' }), /已删除/)
    assert.equal(diary.entries().length, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
