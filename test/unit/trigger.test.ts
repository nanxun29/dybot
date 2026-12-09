import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { decideTrigger, ruleStillEnabled } from '../../src/policy/trigger.ts'
import type { ChannelEvent } from '../../src/types.ts'

const cfgWith = (patch: (c: typeof DEFAULT_CONFIG) => void) => {
  const c = structuredClone(DEFAULT_CONFIG)
  c.accounts.owner.uid = '1001'
  c.accounts.avatar.uid = '2002'
  c.accounts.trustedUsers = [{ uid: '3003', level: 'admin' }]
  patch(c)
  return c
}

const rule = (c: typeof DEFAULT_CONFIG, scope: 'ownerWorks' | 'otherWorks', cond: keyof typeof c.features.triggers.ownerWorks, patch: Record<string, unknown>) => {
  c.features.triggers[scope][cond] = { ...c.features.triggers[scope][cond], ...patch }
}

const dm = (over: Partial<ChannelEvent> = {}): ChannelEvent => ({
  id: 'e1', type: 'dm.received', at: 1000, receivedBy: 'avatar', sendAs: 'avatar',
  actorId: '9009', source: 'ws', confidence: 'high', conversationId: 'conv1', text: '在吗', ...over,
})

const atWork = (over: Partial<ChannelEvent> = {}): ChannelEvent => ({
  id: 'e2', type: 'avatar.mention', at: 1000, receivedBy: 'avatar', sendAs: 'avatar',
  actorId: '9009', source: 'notify', confidence: 'high', locator: 'notify-ids',
  workId: 'w1', workAuthorId: '8888', commentId: 'c1', text: '@机器人 这是什么', ...over,
})

const ownerWork = (over: Partial<ChannelEvent> = {}) => atWork({ workAuthorId: '1001', ...over })

test('急停压倒一切', () => {
  const cfg = cfgWith((c) => { c.runtime.emergencyStop = true; c.runtime.mode = 'auto' })
  assert.equal(decideTrigger(dm(), cfg).reason, 'emergency_stop')
})

test('两个作品范围的作用域开关独立生效', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'ownerWorks', 'ownerMentionsAvatar', { enabled: true, mode: 'auto' })
    c.features.triggers.scopes.ownerWorks = false
  })
  const r = decideTrigger(ownerWork({ actorId: '1001' }), cfg)
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'ownerWorks_out_of_scope')
})

test('主人作品与其它作品是两套矩阵：只开主人作品，不影响他人作品', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'ownerWorks', 'anyoneMentionsAvatar', { enabled: true, mode: 'auto' })
    rule(c, 'otherWorks', 'anyoneMentionsAvatar', { enabled: false })
  })
  const onOwner = decideTrigger(ownerWork(), cfg)
  assert.equal(onOwner.allow, true, '主人作品下的网友 @ 应放行')
  assert.equal(onOwner.condition, 'anyoneMentionsAvatar')

  const onOther = decideTrigger(atWork(), cfg)
  assert.equal(onOther.allow, false)
  assert.equal(onOther.reason, 'rule_disabled:anyoneMentionsAvatar')
  assert.equal(ruleStillEnabled(cfg, onOther.condition, '8888'), false)
})

test('八种条件各自独立：关闭普通评论不影响提问评论', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'ownerWorks', 'newComment', { enabled: false })
    rule(c, 'ownerWorks', 'questionComment', { enabled: true, mode: 'auto' })
  })
  const q = decideTrigger(ownerWork({ type: 'comment.created' }), cfg, { isQuestion: true })
  assert.equal(q.allow, true)
  assert.equal(q.condition, 'questionComment')

  const plain = decideTrigger(ownerWork({ type: 'comment.created' }), cfg, { isQuestion: false })
  assert.equal(plain.allow, false)
  assert.equal(plain.reason, 'rule_disabled:newComment')
})

test('主人 @ 机器人 / 网友 @ 机器人 / 网友 @ 主人 是三条不同规则', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'ownerWorks', 'anyoneMentionsAvatar', { enabled: false })
    rule(c, 'ownerWorks', 'anyoneMentionsOwner', { enabled: true, mode: 'auto', approvalRequired: false })
  })
  const byOwner = decideTrigger(ownerWork({ actorId: '1001' }), cfg)
  assert.equal(byOwner.condition, 'ownerMentionsAvatar')

  const byStranger = decideTrigger(ownerWork({ actorId: '9009' }), cfg)
  assert.equal(byStranger.allow, false, '网友 @ 机器人那条是关的')
  assert.equal(byStranger.reason, 'rule_disabled:anyoneMentionsAvatar')

  const atOwner = decideTrigger(ownerWork({ type: 'owner.mention', actorId: '9009' }), cfg)
  assert.equal(atOwner.allow, true)
  assert.equal(atOwner.condition, 'anyoneMentionsOwner')
})

test('主人委托（ownerTask）单独一条规则：主人回复别人评论时命中 ownerTask', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'ownerWorks', 'ownerMentionsAvatar', { enabled: false })
    rule(c, 'ownerWorks', 'ownerTask', { enabled: true, mode: 'auto' })
  })
  const r = decideTrigger(ownerWork({ actorId: '1001', parentCommentId: 'c0', replyTargetId: 'c0' }), cfg, { ownerTask: true })
  assert.equal(r.allow, true)
  assert.equal(r.condition, 'ownerTask')
})

test('规则级过滤：拒绝名单优先于放行', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'otherWorks', 'anyoneMentionsAvatar', { enabled: true, mode: 'auto', deniedUsers: ['9009'] })
  })
  const r = decideTrigger(atWork(), cfg)
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'rule_denied_user')
})

test('规则级过滤：作品黑白名单与作者黑白名单', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'otherWorks', 'anyoneMentionsAvatar', { enabled: true, mode: 'auto', workBlacklist: ['w1'] })
  })
  assert.equal(decideTrigger(atWork(), cfg).reason, 'rule_work_blacklisted')

  const cfg2 = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'otherWorks', 'anyoneMentionsAvatar', { enabled: true, mode: 'auto', authorWhitelist: ['7777'] })
  })
  assert.equal(decideTrigger(atWork(), cfg2).reason, 'rule_author_not_allowed')
})

test('评论时效：超过规则允许小时数直接拒绝', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'otherWorks', 'anyoneMentionsAvatar', { enabled: true, mode: 'auto', commentMaxAgeHours: 1 })
  })
  const old = atWork({ at: 1000 })
  const r = decideTrigger(old, cfg, { now: 1000 + 2 * 3_600_000 })
  assert.equal(r.reason, 'rule_comment_too_old')
})

test('approvalRequired 会把 auto 降级为 approval', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'otherWorks', 'anyoneMentionsAvatar', { enabled: true, mode: 'auto', approvalRequired: true })
  })
  const r = decideTrigger(atWork(), cfg)
  assert.equal(r.allow, true)
  assert.equal(r.mode, 'approval')
})

test('定位不可信时公开回复不放行', () => {
  const cfg = cfgWith((c) => {
    c.runtime.mode = 'auto'
    rule(c, 'otherWorks', 'anyoneMentionsAvatar', { enabled: true, mode: 'auto' })
  })
  const r = decideTrigger(atWork({ confidence: 'low' }), cfg)
  assert.equal(r.allow, false)
  assert.equal(r.reason, 'uncertain_target')
})

test('私信：功能开关、陌生人、observe 三条路径', () => {
  const off = cfgWith((c) => { c.runtime.mode = 'auto'; c.features.privateMessage.enabled = false })
  assert.equal(decideTrigger(dm(), off).reason, 'feature_disabled')

  const noStranger = cfgWith((c) => { c.runtime.mode = 'auto'; c.features.privateMessage.allowStrangers = false })
  assert.equal(decideTrigger(dm(), noStranger).reason, 'stranger_disabled')
  assert.equal(decideTrigger(dm({ actorId: '1001' }), noStranger).intent, 'reply')

  const observe = cfgWith((c) => { c.runtime.mode = 'observe' })
  assert.equal(decideTrigger(dm(), observe).intent, 'record')
})

test('群聊：关闭即拒绝；mentionOnly 时未 @ 不触发', () => {
  const off = cfgWith((c) => { c.runtime.mode = 'auto' })
  assert.equal(decideTrigger({ ...dm(), type: 'group.mention', groupId: 'g1' }, off).reason, 'feature_disabled')

  const on = cfgWith((c) => { c.runtime.mode = 'auto'; c.features.group.enabled = true; c.features.group.mentionOnly = true })
  assert.equal(decideTrigger({ ...dm(), type: 'group.received', groupId: 'g1' }, on).reason, 'not_mentioned')
  assert.equal(decideTrigger({ ...dm(), type: 'group.mention', groupId: 'g1' }, on).intent, 'reply')
})

test('机器人自己的消息永不触发', () => {
  const cfg = cfgWith((c) => { c.runtime.mode = 'auto' })
  assert.equal(decideTrigger(dm({ actorId: '2002' }), cfg).reason, 'from_self')
})
