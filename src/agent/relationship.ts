import type { Db } from '../store/db.ts'

/**
 * 关系与情绪（PR-12）。
 * 两者都可独立关闭：关闭时读接口返回中性值，写接口直接 no-op，
 * 不允许「关掉了但还在偷偷影响回复」。
 */

const DAY = 86_400_000

export interface Relationship {
  uid: string
  affinity: number
  interactions: number
  lastInteract?: number
  notes?: string
  label: string
}

export function affinityLabel(a: number): string {
  if (a >= 0.8) return '亲近'
  if (a >= 0.65) return '朋友'
  if (a >= 0.5) return '熟人'
  if (a >= 0.35) return '点头之交'
  return '陌生'
}

export interface RelationshipOptions {
  enabled: () => boolean
  now?: () => number
  /** 多少天不互动就向 0.5 回归一半 */
  halfLifeDays?: number
}

export function createRelationshipStore(db: Db, opts: RelationshipOptions) {
  const now = opts.now ?? (() => Date.now())
  const halfLife = opts.halfLifeDays ?? 30

  const decayTo = (affinity: number, lastInteract: number | undefined, at: number): number => {
    if (lastInteract === undefined) return affinity
    const days = (at - lastInteract) / DAY
    if (days <= 0) return affinity
    const k = Math.pow(0.5, days / halfLife)
    return 0.5 + (affinity - 0.5) * k
  }

  const read = (uid: string, at = now()): Relationship | undefined => {
    const row = db.prepare('SELECT * FROM relationship WHERE uid = ?').get(uid) as
      | Record<string, unknown>
      | undefined
    if (!row) return undefined
    const lastInteract = row.last_interact === null || row.last_interact === undefined ? undefined : Number(row.last_interact)
    const affinity = decayTo(Number(row.affinity), lastInteract, at)
    return {
      uid,
      affinity,
      interactions: Number(row.interactions),
      lastInteract,
      notes: (row.notes as string) ?? undefined,
      label: affinityLabel(affinity),
    }
  }

  return {
    get(uid: string): Relationship | undefined {
      if (!opts.enabled()) return undefined
      return read(uid)
    },

    /** 每次有效互动 +delta（默认 0.02），上限 1；关闭时 no-op */
    interact(uid: string, delta = 0.02, note?: string): Relationship | undefined {
      if (!opts.enabled()) return undefined
      const at = now()
      const cur = read(uid, at)
      const next = Math.max(0, Math.min(1, (cur?.affinity ?? 0.5) + delta))
      db.prepare(
        `INSERT INTO relationship (uid, affinity, interactions, last_interact, notes, updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(uid) DO UPDATE SET
           affinity = excluded.affinity,
           interactions = relationship.interactions + 1,
           last_interact = excluded.last_interact,
           notes = COALESCE(excluded.notes, relationship.notes),
           updated_at = excluded.updated_at`,
      ).run(uid, next, (cur?.interactions ?? 0) + 1, at, note ?? null, at)
      return read(uid, at)
    },
  }
}

export type MoodLabel = 'neutral' | 'happy' | 'low' | 'excited' | 'annoyed'

export interface Mood {
  value: number
  label: MoodLabel
  updatedAt: number
}

const MOOD_LABEL = (v: number): MoodLabel => {
  if (v >= 0.5) return 'excited'
  if (v >= 0.15) return 'happy'
  if (v <= -0.5) return 'annoyed'
  if (v <= -0.15) return 'low'
  return 'neutral'
}

export interface MoodOptions {
  enabled: () => boolean
  now?: () => number
  halfLifeHours?: number
}

export function createMoodStore(db: Db, opts: MoodOptions) {
  const now = opts.now ?? (() => Date.now())
  const halfLifeHours = opts.halfLifeHours ?? 6

  const decay = (value: number, updatedAt: number, at: number): number => {
    const hours = (at - updatedAt) / 3_600_000
    if (hours <= 0) return value
    return value * Math.pow(0.5, hours / halfLifeHours)
  }

  return {
    current(): Mood {
      if (!opts.enabled()) return { value: 0, label: 'neutral', updatedAt: now() }
      const row = db.prepare("SELECT * FROM mood_state WHERE id = 'main'").get() as
        | Record<string, unknown>
        | undefined
      const at = now()
      const value = row ? decay(Number(row.value), Number(row.updated_at), at) : 0
      return { value, label: MOOD_LABEL(value), updatedAt: at }
    },

    /** delta ∈ [-1,1]，累加后裁剪；关闭时 no-op */
    nudge(delta: number): Mood {
      const at = now()
      if (!opts.enabled()) return { value: 0, label: 'neutral', updatedAt: at }
      const cur = this.current()
      const value = Math.max(-1, Math.min(1, cur.value + delta))
      db.prepare(
        `INSERT INTO mood_state (id, value, label, updated_at) VALUES ('main', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET value = excluded.value, label = excluded.label, updated_at = excluded.updated_at`,
      ).run(value, MOOD_LABEL(value), at)
      return { value, label: MOOD_LABEL(value), updatedAt: at }
    },

    /** 给提示词用的一句话；关闭时返回空串，调用方据此不加段落 */
    describe(): string {
      if (!opts.enabled()) return ''
      const m = this.current()
      if (m.label === 'neutral') return ''
      const text: Record<MoodLabel, string> = {
        neutral: '',
        happy: '你现在心情不错，说话轻快一些，但不夸张。',
        excited: '你现在很兴奋，可以更热情，但别刷屏。',
        low: '你现在有点低落，话少一些，不要强行热闹。',
        annoyed: '你现在有点不耐烦，别硬聊，简短回应即可。',
      }
      return text[m.label]
    },
  }
}
