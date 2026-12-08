import type { ChannelEvent, TriggerDecision } from '../types.ts'
import type { DouyinConfig } from '../config/schema.ts'
import { relationOf, resolveMode, withContactOverride, withWorkOverride, lookupContactOverride, lookupWorkOverride } from '../config/merge.ts'

export interface TriggerContext {
  /** 群内是否真的 @ 了机器人（由通道判定后写入事件类型） */
  mentionedAvatar?: boolean
}

export interface TriggerResult extends TriggerDecision {
  feature: string
  mode: string
  triggerId?: string
}

const allowRecord = (feature: string, mode: string, reason: string): TriggerResult => ({
  allow: true,
  intent: 'record',
  reason,
  feature,
  mode,
})

const deny = (feature: string, mode: string, reason: string): TriggerResult => ({
  allow: false,
  intent: 'record',
  reason,
  feature,
  mode,
})

/**
 * 触发策略：纯函数，不读网络、不调模型。
 * 顺序不可调换：急停 → 全局 → 功能开关 → 触发条件 → 范围 → 可信度。
 */
export function decideTrigger(
  rawEvent: ChannelEvent,
  rawCfg: DouyinConfig,
  ctx: TriggerContext = {},
): TriggerResult {
  // 1. 急停最高优先级
  if (rawCfg.runtime.emergencyStop) return deny('runtime', rawCfg.runtime.mode, 'emergency_stop')
  if (!rawCfg.runtime.enabled) return deny('runtime', rawCfg.runtime.mode, 'runtime_disabled')
  if (rawCfg.runtime.mode === 'disabled') return deny('runtime', 'disabled', 'mode_disabled')

  // 覆盖层：作品级 / 联系人级
  const cfg = withWorkOverride(withContactOverride(rawCfg, lookupContactOverride(rawCfg, rawEvent.actorId)), lookupWorkOverride(rawCfg, rawEvent.workId))
  const relation = rawEvent.actorRelation ?? relationOf(cfg, rawEvent.actorId)

  // 自己发的消息不触发
  if (relation === 'self' || rawEvent.actorId === cfg.accounts.avatar.uid) {
    return deny('identity', cfg.runtime.mode, 'from_self')
  }

  switch (rawEvent.type) {
    case 'dm.received':
      return decideDm(rawEvent, cfg, relation)
    case 'group.received':
    case 'group.mention':
      return decideGroup(rawEvent, cfg, relation, ctx)
    case 'avatar.mention':
    case 'comment.created':
      return decideMention(rawEvent, cfg, relation)
    case 'owner.mention':
      return decideOwnerMention(rawEvent, cfg, relation)
    case 'comment.replied':
    case 'owner.comment.replied':
      return decideCommentReply(rawEvent, cfg, relation)
    case 'owner.work.published':
      return allowRecord('creatorWatch', resolveMode(cfg.runtime.mode, cfg.features.creatorWatch.mode), 'work_published')
    case 'channel.lost':
    case 'channel.restored':
      return allowRecord('channel', cfg.runtime.mode, 'channel_state')
    default:
      return deny('unknown', cfg.runtime.mode, `unknown_event_type:${String(rawEvent.type)}`)
  }
}

function decideDm(e: ChannelEvent, cfg: DouyinConfig, relation: string): TriggerResult {
  const f = cfg.features.privateMessage
  const mode = resolveMode(cfg.runtime.mode, f.mode)
  if (!f.enabled) return deny('privateMessage', mode, 'feature_disabled')
  if (e.actorId && f.blacklist.includes(e.actorId)) return deny('privateMessage', mode, 'blacklisted')
  if (f.whitelist.length > 0 && e.actorId && !f.whitelist.includes(e.actorId)) {
    return deny('privateMessage', mode, 'not_whitelisted')
  }
  if (relation === 'owner' && !f.allowOwner) return deny('privateMessage', mode, 'owner_disabled')
  if (relation === 'stranger' && !f.allowStrangers) return deny('privateMessage', mode, 'stranger_disabled')
  if (mode === 'observe') return allowRecord('privateMessage', mode, 'observe_only')
  return { allow: true, intent: 'reply', reason: 'dm_allowed', feature: 'privateMessage', mode }
}

function decideGroup(e: ChannelEvent, cfg: DouyinConfig, relation: string, ctx: TriggerContext): TriggerResult {
  const f = cfg.features.group
  const mode = resolveMode(cfg.runtime.mode, f.mode)
  if (!f.enabled) return deny('group', mode, 'feature_disabled')
  const gid = e.groupId
  if (gid && f.blacklist.includes(gid)) return deny('group', mode, 'group_blacklisted')
  if (f.whitelist.length > 0 && gid && !f.whitelist.includes(gid)) return deny('group', mode, 'group_not_whitelisted')
  const mentioned = e.type === 'group.mention' || ctx.mentionedAvatar === true
  if (f.mentionOnly && !mentioned) return deny('group', mode, 'not_mentioned')
  if (mode === 'observe') return allowRecord('group', mode, 'observe_only')
  return { allow: true, intent: 'reply', reason: 'group_allowed', feature: 'group', mode }
}

function decideMention(e: ChannelEvent, cfg: DouyinConfig, relation: string): TriggerResult {
  const f = cfg.features.mention
  if (!f.enabled) return deny('mention', resolveMode(cfg.runtime.mode, f.mode), 'feature_disabled')

  // 作品范围
  const isOwnerWork = Boolean(cfg.accounts.owner.uid && e.workAuthorId === cfg.accounts.owner.uid)
  if (isOwnerWork && !f.scopes.ownerWorks) return deny('mention', resolveMode(cfg.runtime.mode, f.mode), 'owner_works_out_of_scope')
  if (!isOwnerWork && !f.scopes.otherWorks) return deny('mention', resolveMode(cfg.runtime.mode, f.mode), 'other_works_out_of_scope')

  const trigger =
    relation === 'owner'
      ? f.triggers.ownerMentionsAvatar
      : relation === 'trusted'
        ? f.triggers.trustedUserMentionsAvatar
        : f.triggers.anyoneMentionsAvatar

  const triggerId =
    relation === 'owner'
      ? 'ownerMentionsAvatar'
      : relation === 'trusted'
        ? 'trustedUserMentionsAvatar'
        : 'anyoneMentionsAvatar'

  if (!trigger.enabled) return { ...deny('mention', resolveMode(cfg.runtime.mode, f.mode), `trigger_disabled:${triggerId}`), triggerId }

  const mode = resolveMode(cfg.runtime.mode, trigger.mode === 'inherit' ? f.mode : trigger.mode)
  if (mode === 'observe') return { ...allowRecord('mention', mode, 'observe_only'), triggerId }

  // 公开回复必须有可靠定位
  if (e.confidence === 'low' && cfg.policy.rejectUncertainReplyTarget) {
    return { ...deny('mention', mode, 'uncertain_target'), triggerId }
  }

  return { allow: true, intent: 'reply', reason: `mention_allowed:${triggerId}`, feature: 'mention', mode, triggerId }
}

function decideOwnerMention(e: ChannelEvent, cfg: DouyinConfig, relation: string): TriggerResult {
  const f = cfg.features.mention
  const mode = resolveMode(cfg.runtime.mode, f.triggers.anyoneMentionsOwner.mode === 'inherit' ? f.mode : f.triggers.anyoneMentionsOwner.mode)
  if (!f.enabled) return deny('mention', mode, 'feature_disabled')
  if (!f.triggers.anyoneMentionsOwner.enabled) return deny('mention', mode, 'trigger_disabled:anyoneMentionsOwner')
  // 自己是主人时不算「网友 @ 主人」
  if (relation === 'owner') return deny('mention', mode, 'owner_is_actor')
  if (cfg.policy.rejectUncertainReplyTarget && e.confidence === 'low') {
    return deny('mention', mode, 'uncertain_target')
  }
  if (mode === 'observe') return allowRecord('mention', mode, 'observe_only')
  return { allow: true, intent: 'reply', reason: 'owner_mention_allowed', feature: 'mention', mode, triggerId: 'anyoneMentionsOwner' }
}

function decideCommentReply(e: ChannelEvent, cfg: DouyinConfig, relation: string): TriggerResult {
  const f = cfg.features.commentReply
  const mode = resolveMode(cfg.runtime.mode, f.mode)
  if (!f.enabled) return deny('commentReply', mode, 'feature_disabled')
  if (f.ownerOnly && relation !== 'owner') return deny('commentReply', mode, 'owner_only')
  if (mode === 'observe') return allowRecord('commentReply', mode, 'observe_only')
  return { allow: true, intent: 'reply', reason: 'comment_reply_allowed', feature: 'commentReply', mode }
}
