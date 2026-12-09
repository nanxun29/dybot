import type { ChannelEvent, DeliveryDecision, RunMode, SendTarget } from '../types.ts'
import type { DouyinConfig, TriggerCondition, TriggerRule } from '../config/schema.ts'
import { resolveMode } from '../config/merge.ts'
import { resolveRule, ruleStillEnabled } from './trigger.ts'

export interface DeliveryStats {
  sendsToday: number
  lastSendAt?: number
  duplicateOperation: boolean
  /** 同一目标（会话/群/作品）最近一小时发送次数 */
  sendsToTargetLastHour?: number
  /** 同一目标最近一次发送时间 */
  lastSendToTargetAt?: number
}

export interface DeliveryInput {
  event: ChannelEvent
  cfg: DouyinConfig
  /** 本次发送使用的账号 */
  sendAs: 'owner' | 'avatar'
  target?: SendTarget
  mode: RunMode
  /** 命中的规则（作品类事件），用于发送前复检 */
  condition?: TriggerCondition
  /** 规则本体：带 maxPerHour / cooldownMs 等频率限制 */
  rule?: TriggerRule
  /** 该事件所属功能当前是否仍然开启（发送前现读） */
  featureEnabled: boolean
  now: number
  stats: DeliveryStats
}

/**
 * 发送闸门：确定性、不经过 LLM、每次现读配置。
 * 顺序即优先级，任何一条不通过即 drop，并给出可审计的原因。
 */
export function gateDelivery(input: DeliveryInput): DeliveryDecision {
  const { cfg, event, now, stats } = input

  if (cfg.runtime.emergencyStop) return { allow: false, reason: 'emergency_stop' }
  if (!cfg.runtime.enabled) return { allow: false, reason: 'runtime_disabled' }
  if (input.sendAs !== 'avatar') return { allow: false, reason: 'owner_readonly' }
  if (event.sendAs !== 'avatar') return { allow: false, reason: 'event_send_as_not_avatar' }
  if (input.mode === 'disabled') return { allow: false, reason: 'mode_disabled' }
  if (!input.featureEnabled) return { allow: false, reason: 'feature_disabled_at_send' }

  // 目标合法性：公开回复必须有作品与评论；私信必须有会话
  const t = input.target
  if (!t) return { allow: false, reason: 'missing_target' }
  if (t.kind === 'comment' && (!t.workId || !t.commentId)) {
    return { allow: false, reason: 'invalid_comment_target' }
  }
  if (t.kind === 'dm' && !t.conversationId) return { allow: false, reason: 'invalid_dm_target' }
  if (t.kind === 'group' && !t.groupId) return { allow: false, reason: 'invalid_group_target' }

  // 公开回复的低可信目标一律不发
  if (t.kind === 'comment' && event.confidence === 'low' && cfg.policy.rejectUncertainReplyTarget) {
    return { allow: false, reason: 'uncertain_target' }
  }

  // 幂等：同一操作已存在直接拒绝（上层返回既有回执）
  if (stats.duplicateOperation) return { allow: false, reason: 'duplicate_operation' }

  // 规则级频率限制：配置里写了就必须生效，否则等于没有
  if (input.rule) {
    const maxPerHour = input.rule.maxPerHour ?? 0
    if (maxPerHour > 0 && (stats.sendsToTargetLastHour ?? 0) >= maxPerHour) {
      return { allow: false, reason: 'rule_hourly_limit' }
    }
    const cooldown = input.rule.cooldownMs ?? 0
    if (cooldown > 0 && stats.lastSendToTargetAt !== undefined && now - stats.lastSendToTargetAt < cooldown) {
      return { allow: false, reason: 'rule_cooldown' }
    }
  }

  if (cfg.policy.rateLimitEnabled) {
    if (cfg.runtime.limits.maxSendsPerDay > 0 && stats.sendsToday >= cfg.runtime.limits.maxSendsPerDay) {
      return { allow: false, reason: 'daily_limit' }
    }
    if (
      cfg.runtime.limits.minIntervalMs > 0 &&
      stats.lastSendAt !== undefined &&
      now - stats.lastSendAt < cfg.runtime.limits.minIntervalMs
    ) {
      return { allow: false, reason: 'min_interval' }
    }
  }

  return { allow: true, reason: 'allowed' }
}

/** 发送前复检：功能/规则是否仍然开启（热更新后可能已关） */
export function isFeatureStillEnabled(cfg: DouyinConfig, event: ChannelEvent, condition?: TriggerCondition): boolean {
  switch (event.type) {
    case 'dm.received':
      return cfg.features.privateMessage.enabled
    case 'group.received':
    case 'group.mention':
      return cfg.features.group.enabled
    case 'comment.created':
    case 'avatar.mention':
    case 'owner.mention':
    case 'comment.replied':
    case 'owner.comment.replied':
      return ruleStillEnabled(cfg, condition, event.workAuthorId)
    default:
      return true
  }
}

export function featureModeOf(cfg: DouyinConfig, event: ChannelEvent, condition?: TriggerCondition): RunMode {
  switch (event.type) {
    case 'dm.received':
      return resolveMode(cfg.runtime.mode, cfg.features.privateMessage.mode)
    case 'group.received':
    case 'group.mention':
      return resolveMode(cfg.runtime.mode, cfg.features.group.mode)
    default: {
      const rule = resolveRule(cfg, condition, event.workAuthorId)
      return rule ? resolveMode(cfg.runtime.mode, rule.mode) : cfg.runtime.mode
    }
  }
}
