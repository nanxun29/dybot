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
    mentionedUserIds: row.mentioned_json ? (JSON.parse(String(row.mentioned_json)) as string[]) : undefined,
    attachments: row.attachments_json
      ? (JSON.parse(String(row.attachments_json)) as ChannelEvent['attachments'])
      : undefined,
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
           conversation_id = ?, seq = ?, text = ?, confidence = ?, locator = ?,
           mentioned_json = COALESCE(mentioned_json, ?),
           attachments_json = COALESCE(attachments_json, ?)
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
        merged.mentionedUserIds ? JSON.stringify(merged.mentionedUserIds) : null,
        merged.attachments?.length ? JSON.stringify(merged.attachments) : null,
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
       group_id, conversation_id, seq, text, source, confidence, locator, mentioned_json, attachments_json, status
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'new')`,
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
    incoming.mentionedUserIds ? JSON.stringify(incoming.mentionedUserIds) : null,
    incoming.attachments?.length ? JSON.stringify(incoming.attachments) : null,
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
  condition?: string
  next_retry_at?: number
  last_error?: string
}

export interface CreateTaskInput {
  eventId: string
  sessionKey: string
  intent: 'record' | 'reply'
  mode: string
  priority?: number
  replyTargetId?: string
  reason?: string
  /** 命中的触发条件（用于发送前复检规则是否还开着） */
  condition?: string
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
    condition: input.condition,
  }
  db.prepare(
    `INSERT INTO tasks (id, event_id, session_key, intent, mode, status, priority, attempts,
                        idempotency_key, created_at, updated_at, reason, condition)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
    input.condition ?? null,
  )
  return { task, isNew: true }
}

export function nextTask(db: Db): TaskRow | undefined {
  return db
    .prepare("SELECT * FROM tasks WHERE status = 'queued' ORDER BY priority ASC, created_at ASC LIMIT 1")
    .get() as TaskRow | undefined
}

export function setTaskStatus(db: Db, id: string, status: string, reason?: string, now = Date.now()): void {
  db.prepare('UPDATE tasks SET status = ?, reason = ?, next_retry_at = NULL, updated_at = ? WHERE id = ?').run(status, n(reason), now, id)
}

export function getTask(db: Db, id: string): TaskRow | undefined {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as unknown as TaskRow | undefined
}

/** 仅用于明确失败（failed）任务的退避排期；uncertain 禁止调用本函数 */
export function scheduleTaskRetry(
  db: Db,
  id: string,
  input: { attempts: number; nextRetryAt: number; error: string; now?: number },
): void {
  db.prepare(
    `UPDATE tasks
     SET status = 'retry_wait', attempts = ?, next_retry_at = ?, last_error = ?, reason = ?, updated_at = ?
     WHERE id = ?`,
  ).run(input.attempts, input.nextRetryAt, input.error, input.error, input.now ?? Date.now(), id)
}

export function listDueRetryTasks(db: Db, now = Date.now(), limit = 50): TaskRow[] {
  return db
    .prepare(
      `SELECT * FROM tasks
       WHERE status = 'retry_wait' AND next_retry_at IS NOT NULL AND next_retry_at <= ?
       ORDER BY priority ASC, next_retry_at ASC LIMIT ?`,
    )
    .all(now, limit) as unknown as TaskRow[]
}

/** 只要该任务曾有任何 pending / confirmed / uncertain 发送记录，就严禁再次发送 */
export function hasNonFailedSendForTask(db: Db, taskId: string): boolean {
  const row = db
    .prepare("SELECT 1 AS hit FROM sends WHERE task_id = ? AND status IN ('pending', 'confirmed', 'uncertain') LIMIT 1")
    .get(taskId) as { hit: number } | undefined
  return Boolean(row?.hit)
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
  const row = db.prepare("SELECT COUNT(*) AS c FROM sends WHERE at >= ? AND status != 'failed'").get(since) as { c: number }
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


export interface DraftRow {
  id: string
  task_id?: string
  event_id?: string
  session_key?: string
  target_json: string
  content: string
  status: string
  edited: number
  created_at: number
  updated_at: number
  reason?: string
}

export function createDraft(
  db: Db,
  input: { taskId: string; eventId: string; sessionKey: string; target: unknown; content: string; reason?: string; now?: number },
): DraftRow {
  const now = input.now ?? Date.now()
  const existing = db.prepare('SELECT * FROM drafts WHERE task_id = ?').get(input.taskId) as unknown as DraftRow | undefined
  if (existing) return existing
  const row: DraftRow = {
    id: randomUUID(),
    task_id: input.taskId,
    event_id: input.eventId,
    session_key: input.sessionKey,
    target_json: JSON.stringify(input.target ?? null),
    content: input.content,
    status: 'pending',
    edited: 0,
    created_at: now,
    updated_at: now,
    reason: input.reason,
  }
  db.prepare(
    `INSERT INTO drafts (id, task_id, event_id, session_key, target_json, content, status, edited, created_at, updated_at, reason)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(row.id, row.task_id!, row.event_id!, row.session_key!, row.target_json, row.content, row.status, 0, now, now, row.reason ?? null)
  return row
}

export function listDrafts(db: Db, status = 'pending', limit = 50): DraftRow[] {
  return db.prepare('SELECT * FROM drafts WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, limit) as unknown as DraftRow[]
}

export function getDraft(db: Db, id: string): DraftRow | undefined {
  return db.prepare('SELECT * FROM drafts WHERE id = ?').get(id) as unknown as DraftRow | undefined
}

export function updateDraft(db: Db, id: string, patch: { content?: string; status?: string; reason?: string }, now = Date.now()): DraftRow | undefined {
  const cur = getDraft(db, id)
  if (!cur) return undefined
  const content = patch.content ?? cur.content
  const status = patch.status ?? cur.status
  db.prepare('UPDATE drafts SET content = ?, status = ?, edited = edited + ?, updated_at = ?, reason = ? WHERE id = ?').run(
    content,
    status,
    patch.content !== undefined && patch.content !== cur.content ? 1 : 0,
    now,
    patch.reason ?? cur.reason ?? null,
    id,
  )
  return getDraft(db, id)
}

/** 发送前先落一条 pending，崩溃后据此判定 uncertain，避免重复发送 */
export function beginSend(db: Db, input: { operationId: string; eventId?: string; taskId?: string; target: unknown; at: number }): void {
  db.prepare(
    `INSERT INTO sends (operation_id, event_id, task_id, target_json, status, at)
     VALUES (?,?,?,?, 'pending', ?)
     ON CONFLICT(operation_id) DO UPDATE SET status = 'pending', code = NULL, at = excluded.at
     WHERE sends.status = 'failed' AND sends.code = 'E_INPUT_NOT_EMPTY'`,
  ).run(input.operationId, n(input.eventId), n(input.taskId), JSON.stringify(input.target ?? null), input.at)
}

/** 启动时把卡在 pending 的发送标记为 uncertain（不自动重发） */
export function settlePendingSends(db: Db, now = Date.now()): number {
  const res = db.prepare("UPDATE sends SET status = 'uncertain', code = 'E_CRASHED_BEFORE_RECEIPT', at = ? WHERE status = 'pending'").run(now)
  return Number(res.changes ?? 0)
}


export interface CursorStore {
  get(key: string): string | undefined
  set(key: string, value: string): void
}

export function createCursorStore(db: Db, now: () => number = () => Date.now()): CursorStore {
  return {
    get(key) {
      const row = db.prepare('SELECT value FROM cursors WHERE key = ?').get(key) as { value: string } | undefined
      return row?.value
    },
    set(key, value) {
      db.prepare(
        `INSERT INTO cursors (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(key, value, now())
    },
  }
}

export function listGroupMembers(db: Db, groupId: string): Array<{ uid: string; name?: string; role?: string }> {
  return db
    .prepare('SELECT uid, name, role FROM group_members WHERE group_id = ? ORDER BY uid')
    .all(groupId) as unknown as Array<{ uid: string; name?: string; role?: string }>
}

/** 待执行任务（重启恢复用）：按创建顺序，避免打乱同一会话的先后 */
export function listQueuedTasks(db: Db, limit = 100): Array<{ id: string; event_id: string; session_key: string; condition?: string; status: string }> {
  return db
    .prepare(
      `SELECT id, event_id, session_key, condition, status FROM tasks
       WHERE status = 'queued' ORDER BY created_at ASC LIMIT ?`,
    )
    .all(limit) as unknown as Array<{ id: string; event_id: string; session_key: string; condition?: string; status: string }>
}

/** 某个发送目标在时间窗内的发送次数（规则级频率限制用） */
export function countSendsForTargetSince(db: Db, targetKey: string, since: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM sends WHERE at >= ? AND status != 'failed' AND target_json LIKE ?")
    .get(since, `%${targetKey}%`) as { c: number }
  return Number(row.c)
}

/** 最近一次发往该目标的时间（冷却期用） */
export function lastSendAtForTarget(db: Db, targetKey: string): number | undefined {
  const row = db
    .prepare('SELECT MAX(at) AS t FROM sends WHERE target_json LIKE ?')
    .get(`%${targetKey}%`) as { t: number | null }
  return row.t == null ? undefined : Number(row.t)
}

export interface ConversationTurn {
  role: 'user' | 'assistant'
  speaker: string
  text: string
  at: number
}

/**
 * 按会话物理隔离读取近期收发对话（仅限 dm 或 group，严禁跨会话混合）。
 * 入站取自 events 表，出站取自已确认发送（status='sent'）的 drafts 表。
 */
export function listRecentConversationTurns(
  db: Db,
  input: { surface: 'dm' | 'group'; conversationId?: string; groupId?: string; excludeEventId?: string; limit?: number },
): ConversationTurn[] {
  const limit = Math.max(1, Math.min(30, input.limit ?? 10))
  const turns: ConversationTurn[] = []

  if (input.surface === 'dm' && input.conversationId) {
    const incoming = db
      .prepare(
        `SELECT id, at, actor_id, actor_name, text FROM events
         WHERE type = 'dm.received' AND conversation_id = ? AND text IS NOT NULL AND TRIM(text) != ''
         ORDER BY at DESC LIMIT ?`,
      )
      .all(input.conversationId, limit + 1) as Array<Record<string, unknown>>
    for (const r of incoming) {
      if (input.excludeEventId && String(r.id) === input.excludeEventId) continue
      turns.push({
        role: 'user',
        speaker: String(r.actor_name || r.actor_id || '对方'),
        text: String(r.text),
        at: Number(r.at),
      })
    }
    const targetPattern = `%"kind":"dm","conversationId":"${input.conversationId}"%`
    const outgoing = db
      .prepare(
        `SELECT content, updated_at FROM drafts
         WHERE status = 'sent' AND target_json LIKE ? AND TRIM(content) != ''
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(targetPattern, limit) as Array<Record<string, unknown>>
    for (const r of outgoing) {
      turns.push({ role: 'assistant', speaker: '我(AI分身)', text: String(r.content), at: Number(r.updated_at) })
    }
  } else if (input.surface === 'group' && input.groupId) {
    const incoming = db
      .prepare(
        `SELECT id, at, actor_id, actor_name, text FROM events
         WHERE type IN ('group.received', 'group.mention') AND group_id = ? AND text IS NOT NULL AND TRIM(text) != ''
         ORDER BY at DESC LIMIT ?`,
      )
      .all(input.groupId, limit + 1) as Array<Record<string, unknown>>
    for (const r of incoming) {
      if (input.excludeEventId && String(r.id) === input.excludeEventId) continue
      turns.push({
        role: 'user',
        speaker: String(r.actor_name || r.actor_id || '群成员'),
        text: String(r.text),
        at: Number(r.at),
      })
    }
    const targetPattern = `%"kind":"group","groupId":"${input.groupId}"%`
    const outgoing = db
      .prepare(
        `SELECT content, updated_at FROM drafts
         WHERE status = 'sent' AND target_json LIKE ? AND TRIM(content) != ''
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(targetPattern, limit) as Array<Record<string, unknown>>
    for (const r of outgoing) {
      turns.push({ role: 'assistant', speaker: '我(AI分身)', text: String(r.content), at: Number(r.updated_at) })
    }
  }

  return turns.sort((a, b) => a.at - b.at).slice(-limit)
}

export interface DshSessionRow {
  session_key: string
  dsh_session_id: string
  workspace_id: string
  title: string
  surface: string
  created_at: number
  updated_at: number
}

export function getDshSession(db: Db, sessionKey: string): DshSessionRow | undefined {
  return db.prepare('SELECT * FROM dsh_sessions WHERE session_key = ?').get(sessionKey) as DshSessionRow | undefined
}

export function upsertDshSession(
  db: Db,
  input: { sessionKey: string; dshSessionId: string; workspaceId: string; title: string; surface: string; now?: number },
): void {
  const ts = input.now ?? Date.now()
  db.prepare(
    `INSERT INTO dsh_sessions (session_key, dsh_session_id, workspace_id, title, surface, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       dsh_session_id = excluded.dsh_session_id,
       workspace_id = excluded.workspace_id,
       title = excluded.title,
       surface = excluded.surface,
       updated_at = excluded.updated_at`,
  ).run(input.sessionKey, input.dshSessionId, input.workspaceId, input.title, input.surface, ts, ts)
}

export function listDshSessions(db: Db): DshSessionRow[] {
  return db.prepare('SELECT * FROM dsh_sessions ORDER BY updated_at DESC').all() as unknown as DshSessionRow[]
}

export function deleteDshSession(db: Db, sessionKey: string): number {
  const res = db.prepare('DELETE FROM dsh_sessions WHERE session_key = ?').run(sessionKey)
  return Number(res.changes ?? 0)
}
