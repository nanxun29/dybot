// 出站橡皮擦：擦掉 AI 味，但绝不能擦掉真实的能力边界。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scrubOutbound, isAiSmell } from '../src/features/eraser.js'
import { parseReply } from '../src/chat/reply.js'

test('擦：客服腔和自我介绍整句丢掉', () => {
  const out = scrubOutbound('作为AI我没有偏好。行吧 那你说。希望对你有所帮助。')
  assert.equal(out, '行吧 那你说。')
})

test('擦：假装有感官的回声腔丢掉', () => {
  assert.equal(scrubOutbound('隐约听见你说今天很累。那就早点睡。'), '那就早点睡。')
})

test('不擦：真实的能力边界必须留着', () => {
  for (const s of ['这图太小了 我没看清', '语音没听清 再说一遍', '我没拿到结果 不确定']) {
    assert.equal(isAiSmell(s), false, s)
    assert.equal(scrubOutbound(s), s)
  }
})

test('不擦：代码和链接里的内容不动', () => {
  const code = '跑这个 `npm test` 就行'
  assert.equal(scrubOutbound(code), code)
})

test('接到回复解析里：擦完什么都不剩就算这轮没话说', () => {
  const r = parseReply('作为AI我不太确定这件事。')
  assert.equal(r.silent, true)
  assert.deepEqual(r.items, [])
})

test('接到回复解析里：正常的一句照发', () => {
  const r = parseReply('行 那你去忙吧')
  assert.equal(r.silent, false)
  assert.equal(r.items[0].value, '行 那你去忙吧')
})
