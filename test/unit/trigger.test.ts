import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { decideTrigger } from '../../src/policy/trigger.ts'
import type { ChannelEvent } from '../../src/types.ts'

const cfgWith = (patch: (c: typeof DEFAULT_CONFIG) => void) => {
  const c = structuredClone(DEFAULT_CONFIG)
  c.accounts.owner.uid = '1001'
  c.accounts.avatar.uid = '2002'
  c.accounts.trustedUsers = [{ uid: '3003', level: 'admin' }]
  patch(c)
  return c
}

const dm = (over: Partial<ChannelEvent> = {}): ChannelEvent => ({
  id: 'e1',
  type: 'dm.received',
  at: 1,
  receivedBy: 'avatar',
  sendAs: 'avatar',
  actorId: '9009',
  source: 'ws',
  confidence: 'high',
  conversationId: 'conv1',
  text: '在吗',
  ...over,
})

const mention = (over: Partial<ChannelEvent> = {}): ChannelEvent => ({
  id: 'e2',
  type: 'avatar.mention',
  at: 1,
  receivedBy: 'avatar',
  sendAs: 'avatar',
  actorId: '9009',
  source: 'notify',
  confidence: 'high',
  locator: 'notify-ids',
  workId: 'w1',
  workAuthorId: '8888',
  commentId: 'c1',
  text: '@机器人 这是什么',
  ...over,
})

test('急停压倒一切', () => {
  const cfg = cfgWith((c) => {
    c.runtime.emergencyStop = true
    c.runtime.mode = 'auto'
  })
  const r = decideTrigger(dm(), cfg)
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'emergency_stop')
})

test('全局 disabled 时任何事件都不进队列', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'disabled'
  })
  assert.equal(decideTrigger(dm(), cfg).reason, 'mode_disabled')
})

test('关闭私信功能后，私信事件被拒绝且原因可审计', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.features.privateMessage.enabled = false
  })
  const r = decideTrigger(dm(), cfg)
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'feature_disabled')
  assert.equal(r.feature, 'privateMessage')
})

test('observe 模式下允许记录但不产生回复意图', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'observe'
  })
  const r = decideTrigger(dm(), cfg)
  assert.equal(r.allow, true)
  assert.equal(r.intent, 'record')
})

test('不允许陌生人时，陌生人私信被拒；主人私信仍可', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.features.privateMessage.allowStrangers = false
  })
  assert.equal(decideTrigger(dm({ actorId: '9009' }), cfg).reason, 'stranger_disabled')
  assert.equal(decideTrigger(dm({ actorId: '1001' }), cfg).intent, 'reply')
})

test('默认只开「主人 @ 机器人」：网友 @ 不触发', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.accounts.owner.uid = '1001'
  })
  const r = decideTrigger(mention({ actorId: '9009' }), cfg)
  assert.equal(r.allow, false)
  assert.match(r.reason, /trigger_disabled:anyoneMentionsAvatar/)
})

test('开启网友 @ 后按模式放行；授权用户走自己那条规则', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.features.mention.triggers.anyoneMentionsAvatar = { enabled: true, mode: 'draft' }
  })
  const r = decideTrigger(mention({ actorId: '9009' }), cfg)
  assert.equal(r.allow, true)
  assert.equal(r.intent, 'reply')
  assert.equal(r.mode, 'draft')
  assert.equal(r.triggerId, 'anyoneMentionsAvatar')

  // 授权用户默认关
  const trusted = decideTrigger(mention({ actorId: '3003' }), cfg)
  assert.equal(trusted.allow, false)
  assert.match(trusted.reason, /trustedUserMentionsAvatar/)
})

test('主人 @ 机器人：默认开启，且直接 auto（受全局限制）', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
  })
  const r = decideTrigger(mention({ actorId: '1001' }), cfg)
  assert.equal(r.allow, true)
  assert.equal(r.triggerId, 'ownerMentionsAvatar')
  assert.equal(r.mode, 'auto')
})

test('身份只看 UID：同昵称的陌生人拿不到主人待遇', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.accounts.owner.nickname = '草荧'
  })
  const impostor = decideTrigger(mention({ actorId: '9009', actorName: '草荧' }), cfg)
  assert.equal(impostor.allow, false)
  const real = decideTrigger(mention({ actorId: '1001', actorName: '草荧' }), cfg)
  assert.equal(real.allow, true)
})

test('定位不可信时，公开回复不放行（宁可不发）', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.features.mention.triggers.anyoneMentionsAvatar = { enabled: true, mode: 'auto' }
  })
  const r = decideTrigger(mention({ actorId: '9009', confidence: 'low', locator: undefined }), cfg)
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'uncertain_target')
})

test('网友 @ 主人：默认关闭；开启后 strangers 可触发，主人自己不算', () => {
  const off = cfgWith((c) => {
    c.runtime.mode = 'auto'
  })
  assert.equal(decideTrigger(mention({ type: 'owner.mention', actorId: '9009' }), off).allow, false)

  const on = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.features.mention.triggers.anyoneMentionsOwner.enabled = true
    c.features.mention.triggers.anyoneMentionsOwner.mode = 'auto'
  })
  const r = decideTrigger(mention({ type: 'owner.mention', actorId: '9009' }), on)
  assert.equal(r.allow, true)
  assert.equal(r.triggerId, 'anyoneMentionsOwner')

  const self = decideTrigger(mention({ type: 'owner.mention', actorId: '1001' }), on)
  assert.equal(self.allow, false)
  assert.equal(self.reason, 'owner_is_actor')
})

test('作品范围：关闭主人作品后，主人作品下的 @ 不触发', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.features.mention.triggers.ownerMentionsAvatar = { enabled: true, mode: 'auto' }
    c.features.mention.scopes.ownerWorks = false
  })
  const r = decideTrigger(mention({ actorId: '1001', workAuthorId: '1001' }), cfg)
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'owner_works_out_of_scope')
})

test('群聊默认关闭；mentionOnly 时未 @ 不触发', () => {
  const off = cfgWith((c) => {
    c.runtime.mode = 'auto'
  })
  assert.equal(decideTrigger({ ...dm(), type: 'group.mention', groupId: 'g1' }, off).reason, 'feature_disabled')

  const on = cfgWith((c) => {
    c.runtime.mode = 'auto'
    c.features.group.enabled = true
    c.features.group.mentionOnly = true
  })
  assert.equal(decideTrigger({ ...dm(), type: 'group.received', groupId: 'g1' }, on).reason, 'not_mentioned')
  assert.equal(decideTrigger({ ...dm(), type: 'group.mention', groupId: 'g1' }, on).intent, 'reply')
})

test('机器人自己发的消息不触发', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
  })
  const r = decideTrigger(dm({ actorId: '2002' }), cfg)
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'from_self')
})
