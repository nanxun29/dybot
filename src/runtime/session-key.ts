import type { ChannelEvent } from '../types.ts'
import type { DouyinConfig } from '../config/schema.ts'

/**
 * Session Key 规则（架构 §5）。
 * 每个联系人 / 每个群 / 每个评论线程各自独立 Session，作品级共享上下文单独一条。
 */
export function sessionKeyFor(event: ChannelEvent, cfg: DouyinConfig): string {
  const avatar = cfg.accounts.avatar.uid || 'avatar'

  switch (event.type) {
    case 'dm.received':
      if (event.actorRelation === 'owner' || event.actorId === cfg.accounts.owner.uid) {
        return `owner:${cfg.accounts.owner.uid || 'owner'}`
      }
      return `dy:${avatar}:dm:${event.actorId ?? 'unknown'}`

    case 'group.received':
    case 'group.mention':
      return `dy:${avatar}:group:${event.groupId ?? 'unknown'}`

    case 'comment.created':
    case 'avatar.mention':
    case 'owner.mention':
    case 'comment.replied':
    case 'owner.comment.replied': {
      const work = event.workId ?? 'nowork'
      const thread = event.threadId ?? event.parentCommentId ?? event.commentId ?? 'nothread'
      return `dy:${avatar}:work:${work}:thread:${thread}`
    }

    case 'owner.work.published':
      return `dy:${avatar}:work:${event.workId ?? 'nowork'}`

    default:
      return `dy:${avatar}:misc:${event.type}`
  }
}

/** 作品级共享上下文键（视频理解缓存等跨线程共享的数据挂在这里） */
export function workContextKey(event: ChannelEvent, cfg: DouyinConfig): string | undefined {
  if (!event.workId) return undefined
  return `dy:${cfg.accounts.avatar.uid || 'avatar'}:work:${event.workId}`
}
