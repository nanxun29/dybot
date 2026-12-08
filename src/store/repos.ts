import { randomUUID } from 'node:crypto'
import type { Db } from './db.ts'
import type { AuditEntry, ChannelEvent, SendReceipt, SendStatus } from '../types.ts'
import { completeEvent, dedupeKeys } from '../core/dedupe.ts'

const n = <T>(v: T | undefined | null): T | null => (v === undefined || v === null ? null : v)

type Row = Record<string, unknown>

function rowToEvent(row: Row): ChannelEvent {
  return {
    id: String(row.id),
    type: row.type as ChannelEvent['type'],
    at: Number(row.at),
    receivedBy: row.received_by as ChannelEvent['receivedBy'],
    sendAs: row.send_as as ChannelEvent['sendAs'],
    actorId: (row.actor_id as string) ?? undefined,
    actorRelation: (row.actor_relation as ChannelEvent['actorRelation']) ?? undefined,
    actorName: (row.actor_name as string) ?? undefined,
    workId: (row.work_id as string) ?? undefined,
    workAuthorId: (row.work_author_id as string) ?? undefined,
    threadId: (row.thread_id as string) ?? undefined,
    commentId: (row.comment_id as string) ?? undefined,
    parentCommentId: (row.parent_comment_id as string) ?? undefined,
    replyTargetId: (row.reply_target_id as string) ?? undefined,
    groupId: (row.group_id as string) ?? undefined,
    conversationId: (row.conversation_id as string) ?? undefined,
    seq: (row.seq as string) ?? undefined,
    text: (row.text as string) ?? undefined,
    source: row.source as ChannelEvent['source'],
    confidence: row.confidence as ChannelEvent['confidence'],
    locator: (row.locator as string) ?? undefined,
  }
}

export interface AppendResult {
  event: ChannelEvent
  isNew: boolean
  filled: string[]
  matchedKey?: string
}

/**
 * 追加事件（跨账号、跨来源去重）。
 * - 命中任一候选键 → 合并（只补空字段），不新建
 * - 未命中 → 新建，并写入全部候选键
 */
export function appendEvent(db: Db, incoming: ChannelEvent): AppendResult {
  const keys = dedupeKeys(incoming)
  let matched: { event_id: string; key: string } | undefined
  let existing: ChannelEvent | undefined

  for (const key of keys) {
    const row = db.prepare('SELECT event_id, key FROM event_keys WHERE key = ?').get(key) as
      | { event_id: string; key: string }
      | undefined
    if (!row) continue
    const existingRow = db.prepare('SELECT * FROM events WHERE id = ?').get(row.event_id) as Row | undefined
    if (!existingRow) continue
    const candidate = rowToEvent(existingRow)
    // 粗键（作品+触发者+时间桶）可能命中同一人的不同评论：
    // 两边都有 commentId 且不同，说明是两条不同评论，继续用下一个键匹配。
    if (candidate.commentId && incoming.commentId && candidate.commentId !== incoming.commentId) continue
    matched = row
    existing = candidate
    break
  }

  if (matched && existing) {
    const { merged, filled } = completeEvent(existing, incoming)
    if (filled.length) {
      db.prepare(
        `UPDATE events SET
           actor_id = ?, actor_relation = ?, actor_name = ?, work_id = ?, work_author_id = ?,
           thread_id = ?, comment_id = ?, parent_comment_id = ?, reply_target_id = ?, group_id = ?,
           conversation_id = ?, seq = ?, text = ?, confidence = ?, locator = ?
         WHERE id = ?`,
      ).run(
        n(merged.actorId),
        n(merged.actorRelation),
        n(merged.actorName),
        n(merged.workId),
        n(merged.workAuthorId),
        n(merged.threadId),
        n(merged.commentId),
        n(merged.parentCommentId),
        n(merged.replyTargetId),
        n(merged.groupId),
        n(merged.conversationId),
        n(merged.seq),
        n(merged.text),
        merged.confidence,
        n(merged.locator),
        merged.id,
      )
    }
    const ins = db.prepare('INSERT OR IGNORE INTO event_keys (key, event_id) VALUES (?, ?)')
    for (const key of keys) ins.run(key, merged.id)
    return { event: merged, isNew: false, filled, matchedKey: matched.key }
  }

  db.prepare(
    `INSERT INTO events (
       id, type, at, received_by, send_as, actor_id, actor_relation, actor_name,
       work_id, work_author_id, thread_id, comment_id, parent_comment_id, reply_target_id,
       group_id, conversation_id, seq, text, source, confidence, locator, status
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'new')`,
  ).run(
    incoming.id,
    incoming.type,
    incoming.at,
    incoming.receivedBy,
    incoming.sendAs,
    n(incoming.actorId),
    n(incoming.actorRelation),
    n(incoming.actorName),
    n(incoming.workId),
    n(incoming.workAuthorId),
    n(incoming.threadId),
    n(incoming.commentId),
    n(incoming.parentCommentId),
    n(incoming.replyTargetId),
    n(incoming.groupId),
    n(incoming.conversationId),
    n(incoming.seq),
    n(incoming.text),
    incoming.source,
    incoming.confidence,
    n(incoming.locator),
  )
  const insKey = db.prepare('INSERT OR IGNORE INTO event_keys (key, event_id) VALUES (?, ?)')
  for (const key of keys) insKey.run(key, incoming.id)
  return { event: incoming, isNew: true, filled: [], matchedKey: keys[0] }
}

export interface TaskRow {
  id: string
  event_id: string
  session_key: string
  intent: string
  mode: string
  status: string
  priority: number
  attempts: number
  idempotency_key: string
  created_at: number
  updated_at: number
  reason?: string
}

export interface CreateTaskInput {
  eventId: string
  sessionKey: string
  intent: 'record' | 'reply'
  mode: string
  priority?: number
  replyTargetId?: string
  reason?: string
  now?: number
}

export function createTask(db: Db, input: CreateTaskInput): { task: TaskRow; isNew: boolean } {
  const idempotencyKey = `${input.eventId}::${input.replyTargetId ?? '-'}`
  const existing = db.prepare('SELECT * FROM tasks WHERE idempotency_key = ?').get(idempotencyKey) as
    | TaskRow
    | undefined
  if (existing) return { task: existing, isNew: false }

  const now = input.now ?? Date.now()
  const task: TaskRow = {
    id: randomUUID(),
    event_id: input.eventId,
    session_key: input.sessionKey,
    intent: input.intent,
    mode: input.mode,
    status: 'queued',
    priority: input.priority ?? 100,
    attempts: 0,
    idempotency_key: idempotencyKey,
    created_at: now,
    updated_at: now,
    reason: input.reason,
  }
  db.prepare(
    `INSERT INTO tasks (id, event_id, session_key, intent, mode, status, priority, attempts,
                        idempotency_key, created_at, updated_at, reason)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    task.id,
    task.event_id,
    task.session_key,
    task.intent,
    task.mode,
    task.status,
    task.priority,
    task.attempts,
    task.idempotency_key,
    task.created_at,
    task.updated_at,
    n(task.reason),
  )
  return { task, isNew: true }
}

export function nextTask(db: Db): TaskRow | undefined {
  return db
    .prepare("SELECT * FROM tasks WHERE status = 'queued' ORDER BY priority ASC, created_at ASC LIMIT 1")
    .get() as TaskRow | undefined
}

export function setTaskStatus(db: Db, id: string, status: string, reason?: string, now = Date.now()): void {
  db.prepare('UPDATE tasks SET status = ?, reason = ?, updated_at = ? WHERE id = ?').run(status, n(reason), now, id)
}

export function recoverTasks(db: Db, now = Date.now()): number {
  const res = db
    .prepare("UPDATE tasks SET status = 'queued', updated_at = ? WHERE status = 'running'")
    .run(now)
  return Number(res.changes ?? 0)
}

export function getSend(db: Db, operationId: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM sends WHERE operation_id = ?').get(operationId) as Record<string, unknown> | undefined
}

export function recordSend(
  db: Db,
  input: {
    operationId: string
    eventId?: string
    taskId?: string
    target: unknown
    receipt: SendReceipt
  },
): void {
  db.prepare(
    `INSERT INTO sends (operation_id, event_id, task_id, target_json, status, message_id, code, at)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(operation_id) DO UPDATE SET
       status = excluded.status, message_id = excluded.message_id, code = excluded.code, at = excluded.at`,
  ).run(
    input.operationId,
    n(input.eventId),
    n(input.taskId),
    JSON.stringify(input.target ?? null),
    input.receipt.status,
    n(input.receipt.messageId),
    n(input.receipt.code),
    input.receipt.at,
  )
}

export function countSendsSince(db: Db, since: number): number {
  const row = db.prepare('SELECT COUNT(*) AS c FROM sends WHERE at >= ?').get(since) as { c: number }
  return Number(row.c)
}

export function lastSendAt(db: Db): number | undefined {
  const row = db.prepare('SELECT MAX(at) AS t FROM sends').get() as { t: number | null }
  return row.t === null ? undefined : Number(row.t)
}

export function logAudit(db: Db, entry: AuditEntry): void {
  db.prepare(
    'INSERT INTO audit (at, event_id, task_id, stage, decision, reason, detail_json) VALUES (?,?,?,?,?,?,?)',
  ).run(
    entry.at ?? Date.now(),
    n(entry.eventId),
    n(entry.taskId),
    entry.stage,
    entry.decision,
    n(entry.reason),
    entry.detail ? JSON.stringify(entry.detail) : null,
  )
}

export function auditOf(db: Db, eventId: string): Array<Record<string, unknown>> {  return db.prepare('SELECT * FROM audit WHERE event_id = ? ORDER BY id ASC').all(eventId) as Array<
    Record<string, unknown>
  >
}

export function touchContact(db: Db, uid: string, relation: string, at: number, name?: string): void {
  db.prepare(
    `INSERT INTO contacts (uid, relation, first_seen, last_seen, note)
     VALUES (?,?,?,?,?)
     ON CONFLICT(uid) DO UPDATE SET last_seen = excluded.last_seen, relation = excluded.relation,
       note = COALESCE(contacts.note, excluded.note)`,
  ).run(uid, relation, at, at, n(name))
}

export function upsertGroupMember(db: Db, groupId: string, uid: string, role: string, name?: string, at = Date.now()): void {
  db.prepare(
    `INSERT INTO group_members (group_id, uid, role, name, updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(group_id, uid) DO UPDATE SET role = excluded.role, name = excluded.name, updated_at = excluded.updated_at`,
  ).run(groupId, uid, role, n(name), at)
}

export function getGroupMember(db: Db, groupId: string, uid: string): { role: string; name?: string } | undefined {
  return db.prepare('SELECT role, name FROM group_members WHERE group_id = ? AND uid = ?').get(groupId, uid) as
    | { role: string; name?: string }
    | undefined
}

export function setEventStatus(db: Db, eventId: string, status: string): void {
  db.prepare('UPDATE events SET status = ? WHERE id = ?').run(status, eventId)
}

export function getEvent(db: Db, eventId: string): ChannelEvent | undefined {
  const row = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as Row | undefined
  return row ? rowToEvent(row) : undefined
}

export type { SendStatus }
