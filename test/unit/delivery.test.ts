import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { gateDelivery, type DeliveryInput } from '../../src/policy/delivery.ts'
import { decideReply } from '../../src/policy/reply.ts'
import type { ChannelEvent } from '../../src/types.ts'

const event: ChannelEvent = {
  id: 'e1',
  type: 'dm.received',
  at: 1000,
  receivedBy: 'avatar',
  sendAs: 'avatar',
  actorId: '9009',
  source: 'ws',
  confidence: 'high',
  conversationId: 'conv1',
}

const makeInput = (over: Partial<DeliveryInput> = {}): DeliveryInput => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.runtime.mode = 'auto'
  return {
    event,
    cfg,
    sendAs: 'avatar',
    target: { kind: 'dm', conversationId: 'conv1' },
    mode: 'auto',
    featureEnabled: true,
    now: 10_000,
    stats: { sendsToday: 0, lastSendAt: undefined, duplicateOperation: false },
    ...over,
  }
}

test('Owner 账号不允许发送（决策 D2，代码级拦截）', () => {
  const r = gateDelivery(makeInput({ sendAs: 'owner' }))
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'owner_readonly')
})

test('急停阻止已生成但未发送的回复', () => {
  const input = makeInput()
  input.cfg.runtime.emergencyStop = true
  assert.equal(gateDelivery(input).reason, 'emergency_stop')
})

test('发送前复检：功能在这期间被关掉就不发', () => {
  assert.equal(gateDelivery(makeInput({ featureEnabled: false })).reason, 'feature_disabled_at_send')
})

test('重复操作被幂等拦截', () => {
  assert.equal(gateDelivery(makeInput({ stats: { sendsToday: 1, duplicateOperation: true } })).reason, 'duplicate_operation')
})

test('日限额与最小间隔生效', () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  const hitDaily = makeInput({ cfg, stats: { sendsToday: cfg.runtime.limits.maxSendsPerDay, duplicateOperation: false } })
  assert.equal(gateDelivery(hitDaily).reason, 'daily_limit')

  const cfg2 = structuredClone(DEFAULT_CONFIG)
  const tooSoon = makeInput({
    cfg: cfg2,
    now: 10_000,
    stats: { sendsToday: 1, lastSendAt: 10_000 - 100, duplicateOperation: false },
  })
  assert.equal(gateDelivery(tooSoon).reason, 'min_interval')
})

test('公开回复目标不可信时不发', () => {
  const input = makeInput({
    event: { ...event, type: 'avatar.mention', commentId: 'c1', workId: 'w1', confidence: 'low' },
    target: { kind: 'comment', workId: 'w1', commentId: 'c1' },
  })
  assert.equal(gateDelivery(input).reason, 'uncertain_target')
})

test('目标不完整时拒绝（宁可不发，不错发）', () => {
  assert.equal(gateDelivery(makeInput({ target: undefined })).reason, 'missing_target')
  assert.equal(
    gateDelivery(makeInput({ target: { kind: 'comment', workId: '', commentId: 'c1' } })).reason,
    'invalid_comment_target',
  )
})

test('回复策略：观察模式只记录，草稿模式不自动发', () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  assert.equal(decideReply({ mode: 'observe', confidence: 'high', isPublic: false }, cfg).action, 'drop')
  assert.equal(decideReply({ mode: 'draft', confidence: 'high', isPublic: false }, cfg).action, 'draft')
  assert.equal(decideReply({ mode: 'approval', confidence: 'high', isPublic: false }, cfg).action, 'approval')
  assert.equal(decideReply({ mode: 'auto', confidence: 'high', isPublic: false }, cfg).action, 'auto')
})

test('敏感内容即使 auto 也走人工审核', () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  const r = decideReply({ mode: 'auto', confidence: 'high', isPublic: true, sensitive: true }, cfg)
  assert.equal(r.action, 'approval')
})
