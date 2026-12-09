import test from 'node:test'
import assert from 'node:assert/strict'
import parserModule from '../src/modules/parser/index.js'

function harness({ settings = {}, watch = async (url) => ({ ok: true, message: `已解析 ${url}` }) } = {}) {
  let onMessage, command
  const replies = []
  const api = {
    settings: () => ({ enabled: true, bilibili: true, douyin: true, ...settings }),
    lazy: () => ({ watch }),
    on: (name, fn) => { if (name === 'message') onMessage = fn },
    command: (x) => { command = x },
    reply: async (msg, text) => replies.push({ msg, text }),
    log: { warn() {} },
  }
  const exports = parserModule.setup(api)
  return { onMessage, command, replies, exports }
}

test('parses supported Bilibili and Douyin links through Aurabot providers', async () => {
  for (const text of ['看 https://www.bilibili.com/video/BV1xx411c7mD', 'https://v.douyin.com/abc123/']) {
    const h = harness()
    const msg = { chatId: 'group:1', text }
    assert.equal(await h.onMessage(msg), false, 'summary side effect must not claim the normal model turn')
    assert.equal(h.replies[0].msg, msg)
    assert.match(h.replies[0].text, /已解析/)
  }
})

test('ignores unsupported links, disabled providers, and parse failures', async () => {
  assert.equal(await harness().onMessage({ chatId: 'private:1', text: 'https://example.org' }), false)
  assert.equal(await harness({ settings: { douyin: false } }).onMessage({ chatId: 'private:1', text: 'https://v.douyin.com/abc/' }), false)
  assert.equal(await harness({ watch: async () => ({ ok: false }) }).onMessage({ chatId: 'private:1', text: 'https://b23.tv/abc' }), false)
})

test('deduplicates only identical full messages; a new question with the same URL continues normally', async () => {
  const h = harness()
  const url = 'https://b23.tv/abc'
  assert.equal(await h.onMessage({ chatId: 'group:1', text: `看看 ${url}` }), false)
  assert.equal(await h.onMessage({ chatId: 'group:1', text: `这个作者是谁？ ${url}` }), false)
  assert.equal(await h.onMessage({ chatId: 'group:1', text: `这个作者是谁？ ${url}` }), true)
  assert.equal(h.replies.length, 1, 'different text with a recently parsed URL skips only automatic parsing')
  assert.match(h.command.run(), /B站 watch 摘要：开启/)
  assert.deepEqual(h.exports.supported(), ['bilibili', 'douyin'])
})

test('ignores a reliable mention addressed to another bot', async () => {
  const h = harness()
  const msg = {
    chatId: 'group:1', text: 'https://b23.tv/abc',
    raw: { self_id: 200, message: [{ type: 'at', data: { qq: '300' } }] },
  }
  assert.equal(await h.onMessage(msg), false)
  assert.equal(h.replies.length, 0)
})

test('does not infer a foreign bot mention without reliable raw mention metadata', async () => {
  const h = harness()
  assert.equal(await h.onMessage({ chatId: 'group:1', text: 'https://b23.tv/abc', mentioned: true }), false)
  assert.equal(h.replies.length, 1)
})
