import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { clampLimits, moreConservative, resolveMode, relationOf, withContactOverride } from '../../src/config/merge.ts'
import { validateConfig } from '../../src/config/validate.ts'

const base = () => structuredClone(DEFAULT_CONFIG)

test('出厂默认是 observe，且没人能一装就自动发', () => {
  const cfg = base()
  assert.equal(cfg.runtime.mode, 'observe')
  assert.equal(cfg.runtime.emergencyStop, false)
  assert.equal(cfg.features.creatorWatch.enabled, false)
  assert.equal(cfg.features.group.enabled, false)
})

test('模式合并取更保守的一方，低层不能放宽高层', () => {
  assert.equal(moreConservative('draft', 'auto'), 'draft')
  assert.equal(resolveMode('draft', 'inherit'), 'draft')
  assert.equal(resolveMode('draft', 'auto'), 'draft')
  assert.equal(resolveMode('auto', 'draft'), 'draft')
  assert.equal(resolveMode('auto', 'auto'), 'auto')

  // 全局 Draft，联系人想 Auto → 仍是 Draft
  const cfg = base()
  cfg.runtime.mode = 'draft'
  const merged = withContactOverride(cfg, { uid: '123', mode: 'auto' })
  assert.equal(resolveMode(merged.runtime.mode, merged.features.privateMessage.mode), 'draft')
})

test('频控参数保留用户自设值（不做硬上限静默截断，支持 0=不限）', () => {
  const kept = clampLimits({ maxSendsPerDay: 9999, minIntervalMs: 10, maxConcurrentSessions: 8 })
  assert.equal(kept.maxSendsPerDay, 9999)
  assert.equal(kept.minIntervalMs, 10)
  assert.equal(kept.maxConcurrentSessions, 8)
  const unlimited = clampLimits({ maxSendsPerDay: 0, minIntervalMs: 0, maxConcurrentSessions: 0 })
  assert.equal(unlimited.maxSendsPerDay, 0)
  assert.equal(unlimited.minIntervalMs, 0)
  assert.equal(unlimited.maxConcurrentSessions, 1)
})

test('校验拒绝：非法部署模式；remote-cdp 必须给端点', () => {
  const bad = base()
  // @ts-expect-error 故意写非法值
  bad.channel.browser.deployMode = 'sdk'
  let r = validateConfig(bad)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.path === 'channel.browser.deployMode'))

  const remote = base()
  remote.channel.browser.deployMode = 'remote-cdp'
  remote.channel.browser.cdpEndpoint = 'not-a-url'
  r = validateConfig(remote)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.path === 'channel.browser.cdpEndpoint'))
})

test('本期不存在协议通道开关（SDK 已移除）', () => {
  const cfg = base()
  assert.equal('sdk' in cfg.channel, false)
})

test('校验拒绝：Owner 与 Avatar 同 UID / 管理员是机器人自己', () => {
  const cfg = base()
  cfg.accounts.owner.uid = '1001'
  cfg.accounts.avatar.uid = '1001'
  let r = validateConfig(cfg)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.path === 'accounts'))

  const cfg2 = base()
  cfg2.accounts.avatar.uid = '2002'
  cfg2.accounts.trustedUsers = [{ uid: '2002', level: 'admin' }]
  r = validateConfig(cfg2)
  assert.equal(r.ok, false)
})

test('校验拒绝：黑白名单冲突', () => {
  const cfg = base()
  cfg.features.privateMessage.whitelist = ['333']
  cfg.features.privateMessage.blacklist = ['333']
  const r = validateConfig(cfg)
  assert.equal(r.ok, false)
})

test('校验自动压缩越界的媒体参数并给出 warning', () => {
  const cfg = base()
  cfg.media.framesPerBatch = 12
  cfg.features.privateMessage.mergeWindowMs = 999_999
  const r = validateConfig(cfg)
  assert.equal(r.ok, true)
  assert.equal(r.config.media.framesPerBatch, 4)
  assert.equal(r.config.features.privateMessage.mergeWindowMs, 60_000)
  assert.ok(r.warnings.length >= 2)
})

test('关系判定只认稳定 UID，不看昵称', () => {
  const cfg = base()
  cfg.accounts.owner.uid = '1001'
  cfg.accounts.avatar.uid = '2002'
  cfg.accounts.trustedUsers = [{ uid: '3003', level: 'admin' }]

  assert.equal(relationOf(cfg, '1001'), 'owner')
  assert.equal(relationOf(cfg, '3003'), 'trusted')
  assert.equal(relationOf(cfg, '2002'), 'self')
  assert.equal(relationOf(cfg, '9999'), 'stranger')
  // 同名不同 UID 仍是陌生人
  cfg.accounts.owner.nickname = '草荧'
  assert.equal(relationOf(cfg, '9999'), 'stranger')
})
