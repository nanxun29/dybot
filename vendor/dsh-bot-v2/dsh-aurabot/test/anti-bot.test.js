import test from 'node:test'
import assert from 'node:assert/strict'
import antiBot from '../src/modules/anti-bot/index.js'
import { BUILTINS } from '../src/modules/index.js'

function harness({ output = '{"attack":true,"confidence":0.95,"reply":"哈？"}', settings = {}, ask = async () => output } = {}) {
  let onMessage
  const replies = []
  const api = {
    settings: () => ({ enabled: true, confidence: 0.75, cooldown: 30, max_reply_length: 20, multi_bot_mode: false, ...settings }),
    on: (event, fn) => { if (event === 'message') onMessage = fn },
    ask,
    reply: async (_msg, reply) => replies.push(reply),
    log: { warn() {} },
  }
  antiBot.setup(api)
  return { onMessage, replies }
}

const groupMsg = (extra = {}) => ({ chatId: 'group:1', kind: 'group', userId: '42', text: '你这机器人真笨', mentioned: true, ...extra })

test('anti-bot is registered exactly once as the built-in anti-bot module', () => {
  assert.equal(antiBot.id, 'anti-bot')
  assert.equal(BUILTINS.filter((module) => module.id === 'anti-bot').length, 1)
  assert.ok(BUILTINS.findIndex((module) => module.id === 'anti-bot') < BUILTINS.findIndex((module) => module.id === 'parser'))
  assert.equal(antiBot.defaults.multi_bot_mode, false)
})

test('single-bot mode is conservative by default and cooldown avoids repeated arbitration', async () => {
  const passive = harness()
  assert.equal(await passive.onMessage(groupMsg({ mentioned: false })), false)
  const onMention = harness()
  assert.equal(await onMention.onMessage(groupMsg()), true)
  assert.equal(await onMention.onMessage(groupMsg()), false)
  const multi = harness({ settings: { multi_bot_mode: true } })
  assert.equal(await multi.onMessage(groupMsg({ mentioned: false })), true)
})

test('claims only a confident attack and returns false for low confidence or malformed output', async () => {
  assert.equal(await harness().onMessage(groupMsg()), true)
  assert.deepEqual(harness({ output: '{"attack":true,"confidence":0.2,"reply":"哈"}' }).replies, [])
  const low = harness({ output: '{"attack":true,"confidence":0.2,"reply":"哈"}' })
  assert.equal(await low.onMessage(groupMsg()), false)
  assert.equal(low.replies.length, 0)
  assert.equal(await harness({ output: 'not-json' }).onMessage(groupMsg()), false)
})

test('ignores mentions of another bot only when raw OneBot metadata is reliable', async () => {
  const foreign = harness()
  assert.equal(await foreign.onMessage(groupMsg({ raw: { self_id: 200, message: [{ type: 'at', data: { qq: '300' } }] } })), false)
  assert.equal(foreign.replies.length, 0)
  const missingMeta = harness()
  assert.equal(await missingMeta.onMessage(groupMsg({ mentioned: true })), true)
})

test('model reply remains bounded plain text and failures stay passive', async () => {
  const hostile = harness({ output: JSON.stringify({ attack: true, confidence: 1, reply: '<script>run</script>' }) })
  assert.equal(await hostile.onMessage(groupMsg()), true)
  assert.deepEqual(hostile.replies, ['<script>run</script>'])
  assert.equal(await harness({ ask: async () => { throw new Error('timeout') } }).onMessage(groupMsg()), false)
})
