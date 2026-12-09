import { randomUUID } from 'node:crypto'
import type { Db } from '../store/db.ts'

/**
 * 人格：纯文本 + 结构化字段，可版本化。
 * 设计目标（decisions §5）：跨会话一致、可回滚、可被 UI 编辑、不被外部消息改写。
 */
export interface PersonaRecord {
  id: string
  version: number
  name: string
  identity: string
  traits: string[]
  style: string
  boundaries: string[]
  interests: string[]
  ownerRelation: string
  createdAt: number
  active: boolean
}

export interface PersonaDraft {
  name: string
  identity: string
  traits?: string[]
  style?: string
  boundaries?: string[]
  interests?: string[]
  ownerRelation?: string
}

const AI_DISCLOSURE =
  '你是抖音上的 AI 分身账号（不是主人本人）。被问到时必须明说自己是 AI，不冒充真人，也不代表主人做承诺。'

export function buildPersonaPrompt(p: PersonaRecord): string {
  const lines: string[] = []
  lines.push(`# 你是「${p.name}」`)
  lines.push(p.identity)
  lines.push('')
  lines.push(AI_DISCLOSURE)
  if (p.ownerRelation) {
    lines.push('')
    lines.push(`## 与主人的关系\n${p.ownerRelation}`)
  }
  if (p.traits.length) lines.push('', `## 性格\n${p.traits.map((t) => `- ${t}`).join('\n')}`)
  if (p.style) lines.push('', `## 表达风格\n${p.style}`)
  if (p.interests.length) lines.push('', `## 兴趣\n${p.interests.map((t) => `- ${t}`).join('\n')}`)
  if (p.boundaries.length) lines.push('', `## 边界\n${p.boundaries.map((t) => `- ${t}`).join('\n')}`)
  lines.push('', `<!-- persona ${p.id} v${p.version} -->`)
  return lines.join('\n')
}

export const DEFAULT_PERSONA_DRAFT: PersonaDraft = {
  name: '抖音分身',
  identity: '你是住在抖音里的 AI 分身，负责替主人日常回私信、群聊和作品评论，说话像普通真人一样随性自然。',
  traits: ['说话简短口语化', '有自己的看法不硬捧', '会接梗但不油腻'],
  style: '像真人打字聊天，一句一两十来字就停，少用书面语和客服套话；想发表情包时自然带一个。',
  boundaries: ['不冒充主人本人（被问到直接坦白是 AI）', '私信隐私绝不带进群聊或评论区', '没看过的视频画面绝不瞎编'],
  ownerRelation: '主人是你的创建者与管理员，优先配合主人安排；对陌生人保持礼貌但有边界。',
}

export function createPersonaStore(db: Db) {
  return {
    /** 仅在尚无任何人格版本时写入默认口语人格（用于生产开箱即用，不覆盖已有配置） */
    ensureDefault(id = 'main', now = Date.now()): PersonaRecord {
      const existing = this.active(id)
      if (existing) return existing
      const versions = this.versions(id)
      if (versions.length) {
        const hit = this.get(id, versions[0])
        if (hit) return hit
      }
      return this.save(DEFAULT_PERSONA_DRAFT, id, now)
    },

    /** 保存即新增版本，旧版本保留可回滚 */
    save(draft: PersonaDraft, id = 'main', now = Date.now()): PersonaRecord {
      const row = db
        .prepare('SELECT MAX(version) AS v FROM persona WHERE id = ?')
        .get(id) as { v: number | null }
      const version = (row.v ?? 0) + 1
      db.prepare('UPDATE persona SET active = 0 WHERE id = ?').run(id)
      db.prepare(
        `INSERT INTO persona (id, version, name, identity, traits, style, boundaries, interests, owner_relation, created_at, active)
         VALUES (?,?,?,?,?,?,?,?,?,?,1)`,
      ).run(
        id,
        version,
        draft.name,
        draft.identity,
        JSON.stringify(draft.traits ?? []),
        draft.style ?? '',
        JSON.stringify(draft.boundaries ?? []),
        JSON.stringify(draft.interests ?? []),
        draft.ownerRelation ?? '',
        now,
      )
      return {
        id,
        version,
        name: draft.name,
        identity: draft.identity,
        traits: draft.traits ?? [],
        style: draft.style ?? '',
        boundaries: draft.boundaries ?? [],
        interests: draft.interests ?? [],
        ownerRelation: draft.ownerRelation ?? '',
        createdAt: now,
        active: true,
      }
    },

    active(id = 'main'): PersonaRecord | undefined {
      const row = db.prepare('SELECT * FROM persona WHERE id = ? AND active = 1').get(id) as
        | Record<string, unknown>
        | undefined
      return row ? toPersona(row) : undefined
    },

    get(id = 'main', version: number): PersonaRecord | undefined {
      const row = db.prepare('SELECT * FROM persona WHERE id = ? AND version = ?').get(id, version) as
        | Record<string, unknown>
        | undefined
      return row ? toPersona(row) : undefined
    },

    versions(id = 'main'): number[] {
      const rows = db.prepare('SELECT version FROM persona WHERE id = ? ORDER BY version DESC').all(id) as Array<{
        version: number
      }>
      return rows.map((r) => r.version)
    },

    /** 回滚：把历史版本重新置为 active（不删除新版本） */
    rollback(id = 'main', version = 1): PersonaRecord | undefined {
      const target = this.get(id, version)
      if (!target) return undefined
      db.prepare('UPDATE persona SET active = 0 WHERE id = ?').run(id)
      db.prepare('UPDATE persona SET active = 1 WHERE id = ? AND version = ?').run(id, version)
      return { ...target, active: true }
    },
  }
}

function toPersona(row: Record<string, unknown>): PersonaRecord {
  return {
    id: String(row.id),
    version: Number(row.version),
    name: String(row.name),
    identity: String(row.identity),
    traits: JSON.parse(String(row.traits ?? '[]')) as string[],
    style: String(row.style ?? ''),
    boundaries: JSON.parse(String(row.boundaries ?? '[]')) as string[],
    interests: JSON.parse(String(row.interests ?? '[]')) as string[],
    ownerRelation: String(row.owner_relation ?? ''),
    createdAt: Number(row.created_at),
    active: Number(row.active) === 1,
  }
}

export { randomUUID }
