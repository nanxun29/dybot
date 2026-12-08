import type { ChannelEvent, DeliveryDecision, RunMode, SendTarget } from '../types.ts'
import type { DouyinConfig } from '../config/schema.ts'
import { resolveMode } from '../config/merge.ts'

export interface DeliveryStats {
  sendsToday: number
  lastSendAt?: number
  duplicateOperation: boolean
}

export interface DeliveryInput {
  event: ChannelEvent
  cfg: DouyinConfig
  /** 本次发送使用的账号 */
  sendAs: 'owner' | 'avatar'
  target?: SendTarget
  mode: RunMode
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

  if (cfg.policy.rateLimitEnabled) {
    if (stats.sendsToday >= cfg.runtime.limits.maxSendsPerDay) {
      return { allow: false, reason: 'daily_limit' }
    }
    if (stats.lastSendAt !== undefined && now - stats.lastSendAt < cfg.runtime.limits.minIntervalMs) {
      return { allow: false, reason: 'min_interval' }
    }
  }

  return { allow: true, reason: 'allowed' }
}

/** 发送前复检：功能开关是否仍然开启（热更新后可能已关） */
export function isFeatureStillEnabled(cfg: DouyinConfig, event: ChannelEvent): boolean {
  switch (event.type) {
    case 'dm.received':
      return cfg.features.privateMessage.enabled
    case 'group.received':
    case 'group.mention':
      return cfg.features.group.enabled
    case 'avatar.mention':
    case 'comment.created':
    case 'owner.mention':
      return cfg.features.mention.enabled
    case 'comment.replied':
    case 'owner.comment.replied':
      return cfg.features.commentReply.enabled
    default:
      return true
  }
}

export function featureModeOf(cfg: DouyinConfig, event: ChannelEvent): RunMode {
  switch (event.type) {
    case 'dm.received':
      return resolveMode(cfg.runtime.mode, cfg.features.privateMessage.mode)
    case 'group.received':
    case 'group.mention':
      return resolveMode(cfg.runtime.mode, cfg.features.group.mode)
    case 'owner.mention':
      return resolveMode(
        cfg.runtime.mode,
        cfg.features.mention.triggers.anyoneMentionsOwner.mode === 'inherit'
          ? cfg.features.mention.mode
          : cfg.features.mention.triggers.anyoneMentionsOwner.mode,
      )
    case 'avatar.mention':
    case 'comment.created':
      return resolveMode(cfg.runtime.mode, cfg.features.mention.mode)
    case 'comment.replied':
    case 'owner.comment.replied':
      return resolveMode(cfg.runtime.mode, cfg.features.commentReply.mode)
    default:
      return cfg.runtime.mode
  }
}
