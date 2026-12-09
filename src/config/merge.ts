import type { FeatureMode, DouyinConfig, ContactOverride, WorkOverride, Limits } from './schema.ts'
import { HARD_LIMITS } from './schema.ts'
import type { RunMode } from '../types.ts'

/**
 * 模式严格程度：数值越小越保守。
 * 合并时**取更保守的一方**，而不是「后者覆盖」。
 * 理由：全局 Draft + 联系人 Auto 必须是 Draft，否则单联系人配置就能绕过全局降级。
 */
export const MODE_RANK: Record<RunMode, number> = {
  disabled: 0,
  observe: 1,
  draft: 2,
  approval: 3,
  auto: 4,
}

const BY_RANK: RunMode[] = ['disabled', 'observe', 'draft', 'approval', 'auto']

export function moreConservative(a: RunMode, b: RunMode): RunMode {
  return MODE_RANK[a] <= MODE_RANK[b] ? a : b
}

/** 功能模式解析：inherit 跟随全局，否则与全局取更保守 */
export function resolveMode(globalMode: RunMode, featureMode: FeatureMode): RunMode {
  if (featureMode === 'inherit') return globalMode
  return moreConservative(globalMode, featureMode)
}

export function clampLimits(limits: Partial<Limits>): Limits {
  const num = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback
  const out: Limits = {
    maxSendsPerDay: Math.min(num(limits.maxSendsPerDay, HARD_LIMITS.maxSendsPerDay), HARD_LIMITS.maxSendsPerDay),
    minIntervalMs: Math.max(num(limits.minIntervalMs, HARD_LIMITS.minIntervalMs), HARD_LIMITS.minIntervalMs),
    maxConcurrentSessions: Math.min(
      Math.max(num(limits.maxConcurrentSessions, HARD_LIMITS.maxConcurrentSessions), 1),
      HARD_LIMITS.maxConcurrentSessions,
    ),
  }
  if (limits.maxTaskRetries !== undefined) {
    out.maxTaskRetries = Math.min(num(limits.maxTaskRetries, 3), 10)
  }
  if (limits.retryBaseMs !== undefined) {
    out.retryBaseMs = Math.max(num(limits.retryBaseMs, 30_000), 1000)
  }
  if (limits.retryMaxMs !== undefined) {
    const base = out.retryBaseMs ?? 30_000
    out.retryMaxMs = Math.max(num(limits.retryMaxMs, 600_000), base)
  }
  return out
}

function qq(rank: RunMode): number {
  return MODE_RANK[rank]
}

/** 应用联系人级覆盖（L4）。只允许让配置更保守，除非该覆盖被显式标记为 owner 授权。 */
export function withContactOverride(cfg: DouyinConfig, override?: ContactOverride): DouyinConfig {
  if (!override) return cfg
  const pm = { ...cfg.features.privateMessage }
  if (override.autoReply === false) pm.enabled = false
  if (override.mode) {
    const resolved = override.mode === 'inherit' ? cfg.runtime.mode : override.mode
    // 联系人级只能更保守
    pm.mode = qq(resolved) <= qq(resolveMode(cfg.runtime.mode, pm.mode))
      ? resolved
      : resolveMode(cfg.runtime.mode, pm.mode)
  }
  if (typeof override.mergeWindowMs === 'number') {
    pm.mergeWindowMs = Math.min(Math.max(override.mergeWindowMs, 1000), 60_000)
  }
  return { ...cfg, features: { ...cfg.features, privateMessage: pm } }
}

/** 应用作品级覆盖（L3） */
export function withWorkOverride(cfg: DouyinConfig, override?: WorkOverride): DouyinConfig {
  if (!override) return cfg
  const cw = { ...cfg.features.creatorWatch }
  if (override.watch === false) cw.enabled = false
  if (override.trigger) cw.trigger = override.trigger
  if (override.mode) {
    const resolved = override.mode === 'inherit' ? cfg.runtime.mode : override.mode
    const current = resolveMode(cfg.runtime.mode, cw.mode)
    cw.mode = qq(resolved) <= qq(current) ? resolved : current
  }
  return { ...cfg, features: { ...cfg.features, creatorWatch: cw } }
}

export function lookupContactOverride(cfg: DouyinConfig, uid?: string): ContactOverride | undefined {
  if (!uid) return undefined
  return cfg.contacts.find((c) => c.uid === uid)
}

export function lookupWorkOverride(cfg: DouyinConfig, workId?: string): WorkOverride | undefined {
  if (!workId) return undefined
  return cfg.works.find((w) => w.id === workId)
}

/** 联系人关系：只认稳定 UID，绝不看昵称 */
export function relationOf(cfg: DouyinConfig, uid?: string): 'owner' | 'trusted' | 'member' | 'stranger' | 'self' {
  if (!uid) return 'stranger'
  if (uid === cfg.accounts.avatar.uid) return 'self'
  if (uid === cfg.accounts.owner.uid) return 'owner'
  if (cfg.accounts.trustedUsers.some((u) => u.uid === uid)) return 'trusted'
  if (cfg.contacts.some((c) => c.uid === uid && c.relation === 'trusted')) return 'trusted'
  return 'stranger'
}

export function isAdmin(cfg: DouyinConfig, uid?: string): boolean {
  if (!uid) return false
  if (uid === cfg.accounts.owner.uid) return true
  return cfg.accounts.trustedUsers.some((u) => u.uid === uid && u.level === 'admin')
}

export { BY_RANK }
