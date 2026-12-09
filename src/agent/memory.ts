import { createHash, randomUUID } from 'node:crypto'
import type { Db } from '../store/db.ts'

/**
 * 长期记忆：SQLite 存储 + 纯 JS BM25 检索 + 重要性加权 + 指数遗忘。
 * 不引向量库：当前规模（单账号社交）下 BM25 足够，且零依赖、可解释、可离线测。
 */
export type MemoryKind = 'fact' | 'episode' | 'relationship' | 'preference' | 'experience'

export interface MemoryItem {
  id: string
  scope: string
  contactUid?: string
  kind: MemoryKind
  text: string
  importance: number
  createdAt: number
  lastHitAt?: number
  sourceRef?: string
  expiresAt?: number
}

export interface RememberInput {
  scope: string
  kind: MemoryKind
  text: string
  importance?: number
  contactUid?: string
  sourceRef?: string
  expiresAt?: number
  now?: number
}

export interface RecallQuery {
  query: string
  scopes: string[]
  limit?: number
  importanceFloor?: number
  now?: number
  halfLifeDays?: number
  bm25?: { k1: number; b: number }
}

export interface RecalledItem extends MemoryItem {
  score: number
  bm25: number
  decay: number
}

/** 中文按 bigram、英文/数字按词切；标点与空白丢弃 */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens: string[] = []
  for (const m of lower.matchAll(/[a-z0-9_]{2,}/g)) tokens.push(m[0])
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    // 单字 + bigram 都收：单字查询（如「猫」）也能命中，bigram 负责区分度
    for (const ch of run) tokens.push(ch)
    for (let i = 0; i < run.length - 1; i += 1) tokens.push(run.slice(i, i + 2))
  }
  return tokens
}

function textHash(scope: string, text: string): string {
  return createHash('sha256').update(`${scope}\u0000${text}`).digest('hex').slice(0, 32)
}

export function decayFactor(ageMs: number, halfLifeDays: number): number {
  if (!Number.isFinite(ageMs) || ageMs <= 0) return 1
  const days = ageMs / 86_400_000
  return Math.pow(0.5, days / Math.max(halfLifeDays, 0.5))
}

export function createMemoryStore(db: Db) {
  return {
    /**
     * 写入记忆。同一 scope 下文本相同视为同一条（更新重要性，不重复入库）。
     * 跨 scope 不去重：私信里的同一句话和评论区的同一句话是不同的记忆。
     */
    remember(input: RememberInput): { item: MemoryItem; isNew: boolean } {
      const now = input.now ?? Date.now()
      const hash = textHash(input.scope, input.text)
      const existing = db
        .prepare('SELECT * FROM memory_items WHERE scope = ? AND text_hash = ?')
        .get(input.scope, hash) as Record<string, unknown> | undefined

      if (existing) {
        const prev = toItem(existing)
        const importance = Math.max(prev.importance, input.importance ?? 0.5)
        db.prepare('UPDATE memory_items SET importance = ?, last_hit_at = ? WHERE id = ?').run(importance, now, prev.id)
        return { item: { ...prev, importance, lastHitAt: now }, isNew: false }
      }

      const item: MemoryItem = {
        id: randomUUID(),
        scope: input.scope,
        contactUid: input.contactUid,
        kind: input.kind,
        text: input.text,
        importance: clamp01(input.importance ?? 0.5),
        createdAt: now,
        sourceRef: input.sourceRef,
        expiresAt: input.expiresAt,
      }
      db.prepare(
        `INSERT INTO memory_items (id, scope, contact_uid, kind, text, importance, created_at, last_hit_at, source_ref, expires_at, text_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        item.id,
        item.scope,
        item.contactUid ?? null,
        item.kind,
        item.text,
        item.importance,
        item.createdAt,
        item.lastHitAt ?? null,
        item.sourceRef ?? null,
        item.expiresAt ?? null,
        hash,
      )
      return { item, isNew: true }
    },

    /** BM25 排序 + 重要性 + 遗忘；只返回调用方 scope 允许的内容 */
    recall(q: RecallQuery): RecalledItem[] {
      const now = q.now ?? Date.now()
      const halfLife = q.halfLifeDays ?? 30
      const floor = q.importanceFloor ?? 0
      const { k1, b } = q.bm25 ?? { k1: 1.2, b: 0.75 }
      const limit = q.limit ?? 8

      if (!q.scopes.length) return []
      if (q.scopes.includes('*')) {
        // 通配仅限 Owner 管理会话
      }
      const placeholders = q.scopes.map(() => '?').join(',')
      const rows = q.scopes.includes('*')
        ? (db.prepare('SELECT * FROM memory_items').all() as Array<Record<string, unknown>>)
        : (db
            .prepare(`SELECT * FROM memory_items WHERE scope IN (${placeholders})`)
            .all(...q.scopes) as Array<Record<string, unknown>>)

      const items = rows
        .map(toItem)
        .filter((i) => !i.expiresAt || i.expiresAt > now)
        .filter((i) => i.importance >= floor)

      if (!items.length) return []

      const docs = items.map((i) => tokenize(i.text))
      const avgdl = docs.reduce((s, d) => s + d.length, 0) / docs.length || 1
      const df = new Map<string, number>()
      for (const d of docs) {
        for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1)
      }
      const N = docs.length
      const qTokens = [...new Set(tokenize(q.query))]

      const scored: RecalledItem[] = items.map((item, idx) => {
        const d = docs[idx] ?? []
        const tf = new Map<string, number>()
        for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1)
        let bm25 = 0
        for (const t of qTokens) {
          const f = tf.get(t)
          if (!f) continue
          const n = df.get(t) ?? 0
          const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
          bm25 += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avgdl)))
        }
        const decay = decayFactor(now - item.createdAt, halfLife)
        const score = bm25 * (0.5 + item.importance) * decay
        return { ...item, bm25, decay, score }
      })

      const ranked = scored
        .filter((i) => (qTokens.length === 0 ? i.importance > 0 : i.bm25 > 0))
        .sort((a, b2) => b2.score - a.score)
        .slice(0, limit)

      const touch = db.prepare('UPDATE memory_items SET last_hit_at = ? WHERE id = ?')
      for (const r of ranked) touch.run(now, r.id)
      return ranked
    },

    list(scope?: string, limit = 50): MemoryItem[] {
      const clean = (scope ?? '').trim()
      const rows =
        !clean || clean === '*'
          ? (db.prepare('SELECT * FROM memory_items ORDER BY created_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>)
          : (db
              .prepare('SELECT * FROM memory_items WHERE scope = ? ORDER BY created_at DESC LIMIT ?')
              .all(clean, limit) as Array<Record<string, unknown>>)
      return rows.map(toItem)
    },

    listScopes(): string[] {
      const rows = db
        .prepare('SELECT DISTINCT scope FROM memory_items ORDER BY scope ASC')
        .all() as Array<{ scope: string }>
      return rows.map((r) => r.scope).filter(Boolean)
    },

    forget(id: string): boolean {
      const res = db.prepare('DELETE FROM memory_items WHERE id = ?').run(id)
      return Number(res.changes ?? 0) > 0
    },

    get(id: string): MemoryItem | undefined {
      const row = db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as Record<string, unknown> | undefined
      return row ? toItem(row) : undefined
    },
  }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v))
}

function toItem(row: Record<string, unknown>): MemoryItem {
  return {
    id: String(row.id),
    scope: String(row.scope),
    contactUid: (row.contact_uid as string) ?? undefined,
    kind: String(row.kind) as MemoryKind,
    text: String(row.text),
    importance: Number(row.importance),
    createdAt: Number(row.created_at),
    lastHitAt: row.last_hit_at === null || row.last_hit_at === undefined ? undefined : Number(row.last_hit_at),
    sourceRef: (row.source_ref as string) ?? undefined,
    expiresAt: row.expires_at === null || row.expires_at === undefined ? undefined : Number(row.expires_at),
  }
}

/**
 * 会话可读的 scope 集合（架构 §5 的表格，落到代码）。
 * 私信读不到群记忆，群读不到私信记忆，公开评论只能读 public。
 */
export function readableScopes(ctx: {
  kind: 'dm' | 'group' | 'comment' | 'owner'
  contactUid?: string
  groupId?: string
  isOwnerContact?: boolean
}): string[] {
  switch (ctx.kind) {
    case 'dm':
      return ctx.contactUid ? [`dm:${ctx.contactUid}`, 'public', ...(ctx.isOwnerContact ? ['owner'] : [])] : ['public']
    case 'group':
      return ctx.groupId ? [`group:${ctx.groupId}`, 'public'] : ['public']
    case 'comment':
      return ['public']
    case 'owner':
      return ['*']
  }
}

/** 写入目标 scope（与读取分离：能读不等于能写） */
export function writeScope(ctx: { kind: 'dm' | 'group' | 'comment' | 'owner'; contactUid?: string; groupId?: string }): string {
  switch (ctx.kind) {
    case 'dm':
      return `dm:${ctx.contactUid ?? 'unknown'}`
    case 'group':
      return `group:${ctx.groupId ?? 'unknown'}`
    case 'comment':
      return 'public'
    case 'owner':
      return 'owner'
  }
}
