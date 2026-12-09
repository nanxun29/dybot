import { createHash } from 'node:crypto'
import type { ChannelEvent } from '../types.ts'

/** 时间桶：同一件事在不同路径被看到的时间差通常在秒级，5 分钟足够宽 */
const WORK_BUCKET_MS = 5 * 60_000
const DM_BUCKET_MS = 2 * 60_000

const bucket = (at: number, size: number) => Math.floor(at / size)

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/**
 * 一条事件的所有候选去重键（从精确到模糊）。
 * 入库时**全部**写入 event_keys，命中任一即视为同一事件。
 * 这样「通知先到（无 commentId）、页面补全后到（有 commentId）」能归一。
 */
export function dedupeKeys(e: ChannelEvent): string[] {
  const keys: string[] = []

  // 1. 评论 ID 最精确
  if (e.commentId) keys.push(`comment:${e.commentId}`)

  // 2. 作品 + 触发者 + 时间桶（粗键）：通知只有 workId+actor 时靠它和页面版本对齐
  if (e.workId && e.actorId) {
    keys.push(`work:${e.workId}:actor:${e.actorId}:b:${bucket(e.at, WORK_BUCKET_MS)}`)
  } else if (e.workId) {
    keys.push(`work:${e.workId}:b:${bucket(e.at, WORK_BUCKET_MS)}`)
  }

  // 3. 作品 + 线程 + 触发者 + 时间桶（细键）：同一作品多条线程时更快命中
  const threadRef = e.threadId ?? e.commentId
  if (e.workId && threadRef) {
    keys.push(`work:${e.workId}:thread:${threadRef}:actor:${e.actorId ?? '?'}:b:${bucket(e.at, WORK_BUCKET_MS)}`)
  }

  // 3. 会话 + 序号（有 seq 时最精确）
  if (e.conversationId && e.seq) {
    keys.push(`dm:${e.conversationId}:seq:${e.seq}`)
  }
  if (e.groupId && e.seq) {
    keys.push(`group:${e.groupId}:seq:${e.seq}`)
  }

  // 4. 会话 + 文本指纹 + 时间桶
  if (e.conversationId && e.text) {
    keys.push(`dm:${e.conversationId}:h:${hashText(e.text)}:b:${bucket(e.at, DM_BUCKET_MS)}`)
  }
  if (e.groupId && e.text) {
    keys.push(`group:${e.groupId}:h:${hashText(e.text)}:b:${bucket(e.at, DM_BUCKET_MS)}`)
  }

  // 5. 兜底：只有在**没有任何精确身份**时才用，否则会让同作品的
  //    多条不同评论在同一时间桶里互相撞键（真实 bug，已被测试抓出）
  if (keys.length === 0) {
    keys.push(`loose:${e.type}:${e.receivedBy}:${e.actorId ?? '?'}:${hashText(e.text ?? '')}:${bucket(e.at, DM_BUCKET_MS)}`)
  }

  return [...new Set(keys)]
}

/** 稳定主键（用于 event.id），取候选键中最精确的一个 */
export function primaryKey(e: ChannelEvent): string {
  return dedupeKeys(e)[0]
}

const COMPLETABLE: Array<keyof ChannelEvent> = [
  'workId',
  'workAuthorId',
  'threadId',
  'commentId',
  'parentCommentId',
  'replyTargetId',
  'groupId',
  'conversationId',
  'actorId',
  'actorName',
  'actorRelation',
  'text',
  'seq',
]

/**
 * 字段补全：只填空，不覆盖。
 * 「通知先到、页面补全」是双账号架构的常态，覆盖会让先到的低质量数据赢。
 */
export function completeEvent(existing: ChannelEvent, incoming: ChannelEvent): {
  merged: ChannelEvent
  filled: string[]
} {
  const merged: ChannelEvent = { ...existing }
  const filled: string[] = []
  for (const field of COMPLETABLE) {
    const cur = existing[field]
    const next = incoming[field]
    if ((cur === undefined || cur === null || cur === '') && next !== undefined && next !== null && next !== '') {
      // 类型上都是可空标量，这里的安全由 COMPLETABLE 白名单保证
      ;(merged as unknown as Record<string, unknown>)[field] = next
      filled.push(String(field))
    }
  }
  if (!existing.mentionedUserIds?.length && incoming.mentionedUserIds?.length) {
    merged.mentionedUserIds = incoming.mentionedUserIds
    filled.push('mentionedUserIds')
  }
  if (!existing.attachments?.length && incoming.attachments?.length) {
    merged.attachments = incoming.attachments
    filled.push('attachments')
  }
  // 可信度只升不降；来源更精确（notify-ids / page-query）时升级
  if (existing.confidence === 'low' && incoming.confidence === 'high') {
    merged.confidence = 'high'
    merged.locator = incoming.locator ?? existing.locator
    filled.push('confidence')
  }
  if (!merged.locator && incoming.locator) merged.locator = incoming.locator
  return { merged, filled }
}
