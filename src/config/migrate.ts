import { SCHEMA_VERSION, defaultOwnerWorksMatrix, defaultOtherWorksMatrix } from './schema.ts'

/**
 * 配置迁移：v1（全局 mention.triggers）→ v2（主人作品/其他作品两套矩阵）。
 * 原则：**尽量保留用户原有意图**，把旧开关映射到新矩阵的对应条件上。
 */
export function migrateConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const cfg = structuredClone(raw) as Record<string, any>
  const version = Number(cfg.schemaVersion ?? 1)

  if (version < 2) {
    const features = (cfg.features ??= {})
    const oldMention = features.mention as
      | { enabled?: boolean; triggers?: Record<string, { enabled?: boolean; mode?: string }>; scopes?: { ownerWorks?: boolean; otherWorks?: boolean } }
      | undefined

    const owner = defaultOwnerWorksMatrix()
    const other = defaultOtherWorksMatrix()
    const map: Array<[string, string]> = [
      ['ownerMentionsAvatar', 'ownerMentionsAvatar'],
      ['anyoneMentionsAvatar', 'anyoneMentionsAvatar'],
      ['anyoneMentionsOwner', 'anyoneMentionsOwner'],
      ['trustedUserMentionsAvatar', 'anyoneMentionsAvatar'],
    ]
    for (const [from, to] of map) {
      const t = oldMention?.triggers?.[from]
      if (!t) continue
      if (typeof t.enabled === 'boolean') owner[to as 'ownerMentionsAvatar'].enabled = t.enabled
      if (typeof t.mode === 'string') owner[to as 'ownerMentionsAvatar'].mode = t.mode as never
      // 旧配置只有一套：两套矩阵都继承，避免升级后行为变静默
      if (typeof t.enabled === 'boolean') other[to as 'anyoneMentionsAvatar'].enabled = t.enabled
      if (typeof t.mode === 'string') other[to as 'anyoneMentionsAvatar'].mode = t.mode as never
    }

    const oldReply = features.commentReply as { enabled?: boolean; mode?: string } | undefined
    for (const matrix of [owner, other]) {
      if (oldReply) {
        matrix.replyToAvatarComment.enabled = Boolean(oldReply.enabled)
        if (oldReply.mode) matrix.replyToAvatarComment.mode = oldReply.mode as never
      }
    }

    features.triggers = {
      ownerWorks: owner,
      otherWorks: other,
      scopes: {
        ownerWorks: oldMention?.scopes?.ownerWorks ?? true,
        otherWorks: oldMention?.scopes?.otherWorks ?? true,
      },
      requireVideoUnderstanding: false,
      replyTarget: 'original_question',
      maxRepliesPerWorkPerHour: 10,
    }
    delete features.mention
    delete features.commentReply

    const memory = (cfg.memory ??= {})
    if (cfg.relationship === undefined) cfg.relationship = { enabled: Boolean(memory.enabled), halfLifeDays: 30 }
    if (cfg.mood === undefined) cfg.mood = { enabled: Boolean(memory.enabled), halfLifeHours: 6 }

    // v1 没有帧数上限与自适应采样，补默认值
    const media = (cfg.media ??= {})
    if (media.maxFrames === undefined) media.maxFrames = 6
    if (media.adaptiveFrameSampling === undefined) media.adaptiveFrameSampling = true

    const channel = (cfg.channel ??= {})
    if (channel.unofficialApi === undefined) channel.unofficialApi = { enabled: false, reads: false, writes: false }

    cfg.schemaVersion = 2
  }

  cfg.schemaVersion = SCHEMA_VERSION
  return cfg
}
