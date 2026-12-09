import assert from 'node:assert/strict'
import { test } from 'node:test'
import stickerSense, { classifyImage } from '../src/modules/sticker-sense/index.js'

function png(width, height) {
  const b = Buffer.alloc(24)
  b.set([0x89, 0x50, 0x4e, 0x47], 0)
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

test('Sticker Sense uses image dimensions and explicit protocol cues', () => {
  assert.equal(classifyImage({ data: png(320, 320) }, 1).kind, 'sticker')
  assert.equal(classifyImage({ data: png(1600, 1200) }, 1).kind, 'photo')
  assert.equal(classifyImage({ data: png(1600, 1200) }, 1, { explicitSticker: true }).kind, 'sticker')
})

test('prompt hook adds image guidance without changing image payload', () => {
  let hook
  const api = {
    on: (name, fn) => { assert.equal(name, 'prompt'); hook = fn },
    settings: () => ({ promptStyle: 'humorous' }),
  }
  stickerSense.setup(api)
  const image = { type: 'image', data: png(1600, 1200).toString('base64'), mediaType: 'image/png', isSticker: true }
  const result = hook([{ type: 'text', text: '[表情包]' }, image])
  assert.match(result.at(-1).text, /机智接梗/)
  assert.equal(result[1], image)
})

test('Sticker Sense handles native IM byte payloads and explicit sticker part types', () => {
  assert.equal(classifyImage({ data: { bytes: png(900, 900) } }, 1).kind, 'photo')
  assert.equal(classifyImage({ type: 'emoji', data: png(900, 900) }, 1, { explicitSticker: true }).kind, 'sticker')

  let hook
  const api = {
    on: (_name, fn) => { hook = fn },
    settings: () => ({ enabled: true, promptStyle: 'gentle' }),
  }
  stickerSense.setup(api)
  const result = hook([
    { type: 'text', text: '抖音来的表情' },
    { type: 'emoji', data: png(900, 900).toString('base64') },
  ])
  assert.match(result.at(-1).text, /表情包/)
  assert.match(result.at(-1).text, /温柔体察/)

  for (const platform of ['qq', 'douyin', 'other-im']) {
    const routed = hook([
      { type: 'text', text: '表情回应' },
      { type: 'image', data: png(900, 900).toString('base64'), isSticker: true },
    ], { chat: { platform } })
    assert.match(routed.at(-1).text, /表情包/, `${platform} should use shared sticker guidance`)
  }
})

test('Sticker Sense can be disabled from its module settings', () => {
  let hook
  stickerSense.setup({ on: (_name, fn) => { hook = fn }, settings: () => ({ enabled: false }) })
  const content = [{ type: 'image', data: png(320, 320).toString('base64') }]
  assert.equal(hook(content), undefined)
})
