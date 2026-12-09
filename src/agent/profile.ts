import type { Db } from '../store/db.ts'

/**
 * 人物档案（PR-11 的落库部分）。
 * 与 `memory_items` 的区别：档案是「对某个人的结构化认识」，会持续合并；
 * 记忆是「一条条可检索的碎片」。两者都遵守联系人间隔离。
 */
export interface ContactProfile {
  uid: string
  relation?: string
  summary?: string
  facts: string[]
  updatedAt: number
}

export function createProfileStore(db: Db) {
  return {
    get(uid: string): ContactProfile | undefined {
      const row = db.prepare('SELECT * FROM contact_profile WHERE uid = ?').get(uid) as
        | Record<string, unknown>
        | undefined
      if (!row) return undefined
      return {
        uid,
        relation: (row.relation as string) ?? undefined,
        summary: (row.summary as string) ?? undefined,
        facts: JSON.parse(String(row.facts_json ?? '[]')) as string[],
        updatedAt: Number(row.updated_at ?? 0),
      }
    },

    /** 合并事实（去重、保序、最多 50 条）；summary 不给就按事实自动拼一句 */
    upsert(input: {
      uid: string
      relation?: string
      facts?: string[]
      summary?: string
      now?: number
    }): ContactProfile {
      const at = input.now ?? Date.now()
      const prev = this.get(input.uid)
      const facts = [...(prev?.facts ?? [])]
      for (const f of input.facts ?? []) {
        if (!f || facts.includes(f)) continue
        facts.push(f)
      }
      const trimmed = facts.slice(-50)
      const summary =
        input.summary ??
        prev?.summary ??
        (trimmed.length ? trimmed.slice(-3).join('；') : undefined)

      db.prepare(
        `INSERT INTO contact_profile (uid, relation, summary, facts_json, updated_at)
         VALUES (?,?,?,?,?)
         ON CONFLICT(uid) DO UPDATE SET
           relation = COALESCE(excluded.relation, contact_profile.relation),
           summary = excluded.summary,
           facts_json = excluded.facts_json,
           updated_at = excluded.updated_at`,
      ).run(input.uid, input.relation ?? null, summary ?? null, JSON.stringify(trimmed), at)

      return { uid: input.uid, relation: input.relation ?? prev?.relation, summary, facts: trimmed, updatedAt: at }
    },

    list(limit = 50): ContactProfile[] {
      const rows = db.prepare('SELECT uid FROM contact_profile ORDER BY updated_at DESC LIMIT ?').all(limit) as Array<{
        uid: string
      }>
      return rows.map((r) => this.get(r.uid)).filter((x): x is ContactProfile => Boolean(x))
    },

    forget(uid: string): boolean {
      const res = db.prepare('DELETE FROM contact_profile WHERE uid = ?').run(uid)
      return Number(res.changes ?? 0) > 0
    },
  }
}
