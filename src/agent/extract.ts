import type { MemoryKind } from './memory.ts'

/**
 * 记忆抽取（PR-11）。
 * 先用确定性规则跑第一层：可解释、可测、零模型成本；
 * 拿不准的交给上层 LLM 二次判断（本模块不调模型，只产出候选）。
 */
export interface Candidate {
  kind: MemoryKind
  text: string
  importance: number
  rule: string
  /** 是否负面偏好（讨厌/不喜欢），供人格与回复策略参考 */
  negative?: boolean
}

interface Rule {
  id: string
  re: RegExp
  kind: MemoryKind
  importance: number
  negative?: boolean
  format: (m: RegExpMatchArray) => string
}

const RULES: Rule[] = [
  {
    id: 'name',
    re: /我(?:叫|是)\s*([\u4e00-\u9fffA-Za-z0-9_]{1,12})(?=[，。！？\s]|$)/,
    kind: 'fact',
    importance: 0.85,
    format: (m) => `用户自称：${m[1]}`,
  },
  {
    id: 'dislike',
    re: /我(?:不喜欢|讨厌|受不了)\s*([^，。！？\n]{1,20})/,
    kind: 'preference',
    importance: 0.65,
    negative: true,
    format: (m) => `用户不喜欢：${m[1]!.trim()}`,
  },
  {
    id: 'like',
    re: /我(?:特别|很|超|最)?(?:喜欢|爱|偏好|常看)\s*([^，。！？\n]{1,20})/,
    kind: 'preference',
    importance: 0.6,
    format: (m) => `用户喜欢：${m[1]!.trim()}`,
  },
  {
    id: 'live',
    re: /我(?:住在|在)\s*([^，。！？\n]{2,20}?)(?:工作|上班|生活|读书)/,
    kind: 'fact',
    importance: 0.7,
    format: (m) => `用户所在地：${m[1]!.trim()}`,
  },
  {
    id: 'plan',
    re: /我(?:打算|准备|计划|要去)\s*([^，。！？\n]{2,30})/,
    kind: 'fact',
    importance: 0.5,
    format: (m) => `用户的计划：${m[1]!.trim()}`,
  },
  {
    id: 'work',
    re: /我(?:是|在做|做)\s*([^，。！？\n]{2,20}?)(?:的|工作|行业|相关)/,
    kind: 'fact',
    importance: 0.6,
    format: (m) => `用户职业相关：${m[1]!.trim()}`,
  },
  {
    id: 'like-en',
    re: /\bi\s+(?:like|love)\s+([^.,!?\n]{2,30})/i,
    kind: 'preference',
    importance: 0.6,
    format: (m) => `用户喜欢：${m[1]!.trim()}`,
  },
]

export function extractCandidates(text: string, max = 5): Candidate[] {
  const out: Candidate[] = []
  const seen = new Set<string>()
  for (const rule of RULES) {
    const m = text.match(rule.re)
    if (!m) continue
    const value = rule.format(m)
    if (seen.has(value)) continue
    seen.add(value)
    out.push({ kind: rule.kind, text: value, importance: rule.importance, rule: rule.id, negative: rule.negative })
    if (out.length >= max) break
  }
  return out
}

/**
 * 规则层 + 模型层两段式抽取。
 * 传了 refiner 就用它做二次判断（可异步），传不了就纯规则——
 * 这样「没有模型」时功能仍在，只是召回低一些。
 */
export async function extractWithRefiner(
  text: string,
  refiner?: (text: string, base: Candidate[]) => Promise<Candidate[]> | Candidate[],
  max = 5,
): Promise<Candidate[]> {
  const base = extractCandidates(text, max)
  if (!refiner) return base
  const extra = await refiner(text, base)
  const merged: Candidate[] = []
  const seen = new Set<string>()
  for (const c of [...base, ...extra]) {
    if (!c?.text || seen.has(c.text)) continue
    seen.add(c.text)
    merged.push(c)
    if (merged.length >= max) break
  }
  return merged
}

/** 从候选里挑出适合写进人物档案的事实（偏好类不算画像事实） */
export function profileFacts(candidates: Candidate[]): string[] {
  return candidates.filter((c) => c.kind === 'fact').map((c) => c.text)
}

/** 是否值得写入长期记忆：低价值闲聊直接丢 */
export function worthRemembering(c: Candidate): boolean {
  return c.importance >= 0.5 && c.text.length >= 4
}
