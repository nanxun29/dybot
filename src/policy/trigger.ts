import type { ChannelEvent, TriggerDecision } from '../types.ts'
import type { DouyinConfig, TriggerCondition, TriggerRule, TriggerMatrix } from '../config/schema.ts'
import { relationOf, resolveMode, withContactOverride, withWorkOverride, lookupContactOverride, lookupWorkOverride, MODE_RANK } from '../config/merge.ts'

export interface TriggerContext {
  /** 群内是否真的 @ 了机器人（由通道判定） */
  mentionedAvatar?: boolean
  /** 这条评论是否被判定为提问（由规则前置或模型分类给出） */
  isQuestion?: boolean
  /** 主人明确委托：主人回复了别人的评论并要求机器人回答 */
  ownerTask?: boolean
  /** 别人的评论是回复机器人某条评论 */
  repliedToAvatar?: boolean
  /** 别人的评论是回复主人某条评论 */
  repliedToOwner?: boolean
  now?: number
}

export interface TriggerResult extends TriggerDecision {
  feature: string
  mode: string
  triggerId?: string
  condition?: TriggerCondition
  rule?: TriggerRule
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

const isWorkEvent = (t: ChannelEvent['type']): boolean =>
  t === 'comment.created' ||
  t === 'avatar.mention' ||
  t === 'owner.mention' ||
  t === 'comment.replied' ||
  t === 'owner.comment.replied'

/** 由事件 + 上下文判定「命中了哪一条规则」 */
export function conditionOf(e: ChannelEvent, cfg: DouyinConfig, ctx: TriggerContext): TriggerCondition | null {
  const relation = e.actorRelation ?? relationOf(cfg, e.actorId)
  switch (e.type) {
    case 'owner.mention':
      return 'anyoneMentionsOwner'
    case 'avatar.mention':
      if (relation === 'owner') return ctx.ownerTask || e.parentCommentId ? 'ownerTask' : 'ownerMentionsAvatar'
      return 'anyoneMentionsAvatar'
    case 'comment.replied':
      return 'replyToAvatarComment'
    case 'owner.comment.replied':
      return 'replyToOwnerComment'
    case 'comment.created': {
      // 评论里 @ 了谁，比「新评论」更具体：先判断 @，再退回 提问/普通
      const mentioned = e.mentionedUserIds ?? []
      if (cfg.accounts.avatar.uid && mentioned.includes(cfg.accounts.avatar.uid)) {
        return relation === 'owner' ? 'ownerMentionsAvatar' : 'anyoneMentionsAvatar'
      }
      if (cfg.accounts.owner.uid && mentioned.includes(cfg.accounts.owner.uid)) {
        return 'anyoneMentionsOwner'
      }
      return ctx.isQuestion ? 'questionComment' : 'newComment'
    }
    default:
      return null
  }
}

function pickMatrix(cfg: DouyinConfig, e: ChannelEvent): { matrix: TriggerMatrix; scope: 'ownerWorks' | 'otherWorks' } | null {
  if (!isWorkEvent(e.type)) return null
  const isOwnerWork = Boolean(cfg.accounts.owner.uid) && e.workAuthorId === cfg.accounts.owner.uid
  // 作品归属不明时按「他人作品」处理：更保守，不会把陌生作品当主人作品自动回
  const scope = isOwnerWork ? 'ownerWorks' : 'otherWorks'
  return { matrix: cfg.features.triggers[scope], scope }
}

function passesFilters(rule: TriggerRule, e: ChannelEvent, ctx: TriggerContext): string | null {
  if (rule.deniedUsers.length && e.actorId && rule.deniedUsers.includes(e.actorId)) return 'rule_denied_user'
  if (rule.allowedUsers.length && e.actorId && !rule.allowedUsers.includes(e.actorId)) return 'rule_user_not_allowed'
  if (rule.workWhitelist.length && e.workId && !rule.workWhitelist.includes(e.workId)) return 'rule_work_not_allowed'
  if (rule.workBlacklist.length && e.workId && rule.workBlacklist.includes(e.workId)) return 'rule_work_blacklisted'
  if (rule.authorWhitelist.length && e.workAuthorId && !rule.authorWhitelist.includes(e.workAuthorId)) return 'rule_author_not_allowed'
  if (rule.authorBlacklist.length && e.workAuthorId && rule.authorBlacklist.includes(e.workAuthorId)) return 'rule_author_blacklisted'
  if (rule.commentMaxAgeHours > 0) {
    const now = ctx.now ?? Date.now()
    const ageHours = (now - e.at) / 3_600_000
    if (ageHours > rule.commentMaxAgeHours) return 'rule_comment_too_old'
  }
  return null
}

/**
 * 触发策略（v2）：主人作品与其它作品各有一套独立矩阵，八个条件逐条配置。
 * 早于规则：急停 → 全局开关 → 作用范围 → 规则开关 → 规则过滤 → 定位可信度。
 */
export function decideTrigger(rawEvent: ChannelEvent, rawCfg: DouyinConfig, ctx: TriggerContext = {}): TriggerResult {
  if (rawCfg.runtime.emergencyStop) return deny('runtime', rawCfg.runtime.mode, 'emergency_stop')
  if (!rawCfg.runtime.enabled) return deny('runtime', rawCfg.runtime.mode, 'runtime_disabled')
  if (rawCfg.runtime.mode === 'disabled') return deny('runtime', 'disabled', 'mode_disabled')

  const cfg = withWorkOverride(
    withContactOverride(rawCfg, lookupContactOverride(rawCfg, rawEvent.actorId)),
    lookupWorkOverride(rawCfg, rawEvent.workId),
  )
  const relation = rawEvent.actorRelation ?? relationOf(cfg, rawEvent.actorId)
  if (relation === 'self' || rawEvent.actorId === cfg.accounts.avatar.uid) {
    return deny('identity', cfg.runtime.mode, 'from_self')
  }

  if (rawEvent.type === 'dm.received') return decideDm(rawEvent, cfg, relation)
  if (rawEvent.type === 'group.received' || rawEvent.type === 'group.mention') {
    return decideGroup(rawEvent, cfg, relation, ctx)
  }
  if (rawEvent.type === 'owner.work.published') {
    return allowRecord('creatorWatch', cfg.runtime.mode, 'work_published')
  }
  if (rawEvent.type === 'channel.lost' || rawEvent.type === 'channel.restored') {
    return allowRecord('channel', cfg.runtime.mode, 'channel_state')
  }

  const picked = pickMatrix(cfg, rawEvent)
  if (!picked) return deny('unknown', cfg.runtime.mode, `unknown_event_type:${String(rawEvent.type)}`)

  if (
    cfg.features.creatorWatch.blockOwnerComments === true &&
    cfg.accounts.owner.uid &&
    rawEvent.actorId === cfg.accounts.owner.uid
  ) {
    return deny('creatorWatch', cfg.runtime.mode, 'owner_comment_blocked')
  }

  if (!cfg.features.triggers.scopes[picked.scope]) {
    return deny('triggers', cfg.runtime.mode, `${picked.scope}_out_of_scope`)
  }

  if (cfg.features.triggers.allowStrangers === false && relation === 'stranger') {
    return deny('triggers', cfg.runtime.mode, 'stranger_disabled')
  }

  const condition = conditionOf(rawEvent, cfg, ctx)
  if (!condition) return deny('triggers', cfg.runtime.mode, 'no_condition')

  const rule = picked.matrix[condition]
  if (!rule.enabled) {
    return { ...deny('triggers', cfg.runtime.mode, `rule_disabled:${condition}`), condition, rule }
  }

  const filterReason = passesFilters(rule, rawEvent, ctx)
  if (filterReason) return { ...deny('triggers', cfg.runtime.mode, filterReason), condition, rule }

  let mode = resolveMode(cfg.runtime.mode, rule.mode)
  if (rule.approvalRequired && MODE_RANK[mode] > MODE_RANK.approval) mode = 'approval'
  if (rule.requireVideoUnderstanding || cfg.features.triggers.requireVideoUnderstanding) {
    // 由上层媒体策略决定是否真的需要看画面；这里只标记，不阻断
  }

  if (mode === 'observe') return { ...allowRecord('triggers', mode, 'observe_only'), condition, rule }
  if (rawEvent.confidence === 'low' && cfg.policy.rejectUncertainReplyTarget) {
    return { ...deny('triggers', mode, 'uncertain_target'), condition, rule }
  }

  return { allow: true, intent: 'reply', reason: `rule_allowed:${condition}`, feature: 'triggers', mode, triggerId: condition, condition, rule }
}

function decideDm(e: ChannelEvent, cfg: DouyinConfig, relation: string): TriggerResult {
  const f = cfg.features.privateMessage
  const mode = resolveMode(cfg.runtime.mode, f.mode)
  if (!f.enabled) return deny('privateMessage', mode, 'feature_disabled')
  const listMode = f.listMode ?? 'auto'
  if (listMode === 'whitelist') {
    if (!e.actorId || !f.whitelist.includes(e.actorId)) return deny('privateMessage', mode, 'not_whitelisted')
  } else if (listMode === 'blacklist') {
    if (e.actorId && f.blacklist.includes(e.actorId)) return deny('privateMessage', mode, 'blacklisted')
  } else if (listMode === 'auto') {
    if (e.actorId && f.blacklist.includes(e.actorId)) return deny('privateMessage', mode, 'blacklisted')
    if (f.whitelist.length > 0 && e.actorId && !f.whitelist.includes(e.actorId)) return deny('privateMessage', mode, 'not_whitelisted')
  }
  if (relation === 'owner' && !f.allowOwner) return deny('privateMessage', mode, 'owner_disabled')
  if (relation === 'stranger' && !f.allowStrangers) return deny('privateMessage', mode, 'stranger_disabled')
  if (mode === 'observe') return allowRecord('privateMessage', mode, 'observe_only')
  return { allow: true, intent: 'reply', reason: 'dm_allowed', feature: 'privateMessage', mode }
}

function decideGroup(e: ChannelEvent, cfg: DouyinConfig, relation: string, ctx: TriggerContext): TriggerResult {
  // 每个群可独立覆盖（whitelist/mentionOnly/mode 等），覆盖只能更保守
  const override = e.groupId ? cfg.features.group.perGroup?.[e.groupId] : undefined
  const f = override ? { ...cfg.features.group, ...override } : cfg.features.group
  const mode = resolveMode(cfg.runtime.mode, f.mode)
  if (!f.enabled) return deny('group', mode, 'feature_disabled')
  const gid = e.groupId
  const listMode = f.listMode ?? 'auto'
  if (listMode === 'whitelist') {
    if (!gid || !f.whitelist.includes(gid)) return deny('group', mode, 'group_not_whitelisted')
  } else if (listMode === 'blacklist') {
    if (gid && f.blacklist.includes(gid)) return deny('group', mode, 'group_blacklisted')
  } else if (listMode === 'auto') {
    if (gid && f.blacklist.includes(gid)) return deny('group', mode, 'group_blacklisted')
    if (f.whitelist.length > 0 && gid && !f.whitelist.includes(gid)) return deny('group', mode, 'group_not_whitelisted')
  }
  const mentioned = e.type === 'group.mention' || ctx.mentionedAvatar === true
  if (f.mentionOnly && !mentioned) return deny('group', mode, 'not_mentioned')
  if (mode === 'observe') return allowRecord('group', mode, 'observe_only')
  return { allow: true, intent: 'reply', reason: 'group_allowed', feature: 'group', mode }
}

/** 发送前复检：规则是否仍然启用（现读配置） */
export function ruleStillEnabled(cfg: DouyinConfig, condition: TriggerCondition | undefined, workAuthorId?: string): boolean {
  if (!condition) return true
  const isOwnerWork = Boolean(cfg.accounts.owner.uid) && workAuthorId === cfg.accounts.owner.uid
  const matrix = isOwnerWork ? cfg.features.triggers.ownerWorks : cfg.features.triggers.otherWorks
  return matrix[condition]?.enabled === true
}

/** 规则解析给上层用（媒体策略、记忆策略、模型） */
export function resolveRule(cfg: DouyinConfig, condition: TriggerCondition | undefined, workAuthorId?: string): TriggerRule | undefined {
  if (!condition) return undefined
  const isOwnerWork = Boolean(cfg.accounts.owner.uid) && workAuthorId === cfg.accounts.owner.uid
  return (isOwnerWork ? cfg.features.triggers.ownerWorks : cfg.features.triggers.otherWorks)[condition]
}
