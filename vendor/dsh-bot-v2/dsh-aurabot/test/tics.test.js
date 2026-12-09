// 口癖刹车：只验判断，不验实现。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAsking, askStreak, stickerStreak, ticHint, shouldDropSticker } from '../src/features/tics.js'

test('反问：只看最后一句', () => {
  assert.equal(isAsking('你今天吃了没啊'), true)
  assert.equal(isAsking('行吧 那我信你 不过你真得吃饭'), false)
  assert.equal(isAsking('我想吃什么都行，你定'), false, '前面的疑问词不算反问')
  assert.equal(isAsking('吃饭吗'), true)
  assert.equal(isAsking(''), false)
})

test('连着两句反问才提醒，只提醒一件事', () => {
  const recent = [{ text: '你最近有啥能看的推荐' }, { text: '你咋不吃呢' }]
  assert.equal(askStreak(recent), true)
  assert.match(ticHint({ recent }), /别再问/)
  assert.equal(ticHint({ recent: [{ text: '行' }, { text: '你咋不吃呢' }] }), '', '只反问一句不打断')
})

test('连着两条挂表情就扣掉这一轮的', () => {
  const recent = [{ text: '好', sticker: true }, { text: '行', sticker: true }]
  assert.equal(shouldDropSticker(recent), true)
  assert.equal(stickerStreak(recent), true)
  assert.equal(shouldDropSticker([{ sticker: true }, { sticker: false }]), false)
  assert.equal(shouldDropSticker([], 2), false)
})

test('上一条太长时提醒短一点', () => {
  assert.match(ticHint({ recent: [{ text: '行' }], lastLen: 60 }), /短点/)
})
