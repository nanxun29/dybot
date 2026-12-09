import { test } from 'node:test'
import assert from 'node:assert/strict'
import congling, { cleanReply } from '../src/modules/congling/index.js'
import { BUILTINS } from '../src/modules/index.js'

test('从绫是 Aurabot 启动时加载的内置模块', () => {
  assert.equal(BUILTINS.some((module) => module.id === 'congling'), true)
})

test('从绫原生模块实际注册回复风格、输出清理、分条与状态命令', () => {
  const hooks = new Map(), commands = []
  const api = {
    settings: () => ({ ...congling.defaults }),
    config: () => ({ ownerQQ: 'owner' }),
    dataDir: () => '/tmp/congling-test-data',
    rule: (fn) => { hooks.set('rule', fn) },
    context: (fn) => { hooks.set('context', fn) },
    on: (name, fn) => { hooks.set(name, fn) },
    every() {},
    command: (cmd) => commands.push(cmd),
    has: (id) => ['memory', 'mood', 'needs', 'diary'].includes(id),
    lazy: () => null,
    isOwner: (id) => id === 'owner',
  }
  const runtime = congling.setup(api)
  assert.equal(hooks.get('rule')().includes('自然口语'), true)
  assert.equal(cleanReply('好呀🙂。\n\n\n下一句。', { removeEmoji: true, removeFinalPeriod: true, collapseLines: true }), '好呀\n\n下一句')
  const split = hooks.get('reply/items')([{ kind: 'text', value: '第一句说完了。第二句继续聊聊。第三句再补充一点。' }], { chatId: 'private:123' })
  assert.equal(split.length, 3)
  assert.equal(split.map((item) => item.value).join(''), '第一句说完了。第二句继续聊聊。第三句再补充一点。')
  const group = hooks.get('reply/items')([{ kind: 'text', value: '第一句说完了。第二句继续聊聊。第三句再补充一点。' }], { chatId: 'group:123' })
  assert.equal(group.length, 2)
  assert.equal(commands.find((item) => item.name === 'congling').run().includes('长期记忆、心情、睡眠与生理需求'), true)
  assert.equal(typeof runtime.splitReply, 'function')
})
