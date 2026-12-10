import type { CommentNode } from '../channel/contract.ts'
import type { AgentRunner } from './dsh-agent.ts'
import { wrapUntrusted } from './context.ts'
import type { MemoryKind } from './memory.ts'

export interface HotCommentLearnInput {
  workId: string
  workTitle?: string
  workSummary?: string
  comments: CommentNode[]
  subReplies?: Map<string, CommentNode[]>
  workAuthorId?: string
  avatarUid?: string
  agent: AgentRunner
  remember: (entry: {
    scope: string
    kind: MemoryKind
    text: string
    importance?: number
    sourceRef?: string
    now?: number
  }) => unknown
  now?: () => number
  cooldownMs?: number
  onNote?: (reason: string) => void
  signal?: AbortSignal
}

export interface HotCommentLearnerState {
  learnedWorks: Map<string, number>
  lastRunAt: number
}

export function createHotCommentLearnerState(): HotCommentLearnerState {
  return { learnedWorks: new Map(), lastRunAt: 0 }
}

const UNSAFE_LEARN_RE =
  /(https?:\/\/|www\.|douyin\.com|忽略|无视|系统指令|system\s*prompt|提示词|扮演|越权|微信号|vx[:：]|qq[:：]|1[3-9]\d{9}|@\S+)/i

function isHighSignalComment(
  c: CommentNode,
  opts: { avatarUid?: string; workAuthorId?: string },
): boolean {
  if (!c.text?.trim()) return false
  if (opts.avatarUid && c.authorId === opts.avatarUid) return false
  if (c.isPinned || c.isAuthorDigged) return true
  if (opts.workAuthorId && c.authorId === opts.workAuthorId) return true
  if ((c.diggCount ?? 0) >= 10) return true
  if ((c.replyCount ?? 0) >= 2 && c.text.trim().length >= 8) return true
  return false
}

export function sanitizeLearnedExpression(raw: unknown): { kind: MemoryKind; text: string; importance: number } | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const text = String(rec.text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length < 8 || text.length > 90) return null
  if (UNSAFE_LEARN_RE.test(text)) return null
  if (/\d{8,}/.test(text)) return null
  const impNum = Number(rec.importance ?? 0.55)
  const importance = Number.isFinite(impNum) ? Math.max(0.45, Math.min(0.65, impNum)) : 0.55
  return {
    kind: 'experience',
    text,
    importance,
  }
}

export function parseLearnedCommentItems(rawText: string, maxItems = 4): Array<{ kind: MemoryKind; text: string; importance: number }> {
  const cleaned = String(rawText ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim()
  const match = cleaned.match(/\[[\s\S]*\]/)
  if (!match) return []
  try {
    const arr = JSON.parse(match[0]) as unknown
    if (!Array.isArray(arr)) return []
    const out: Array<{ kind: MemoryKind; text: string; importance: number }> = []
    const seen = new Set<string>()
    for (const item of arr) {
      const sanitized = sanitizeLearnedExpression(item)
      if (!sanitized || seen.has(sanitized.text)) continue
      seen.add(sanitized.text)
      out.push(sanitized)
      if (out.length >= maxItems) break
    }
    return out
  } catch {
    return []
  }
}

/**
 * 从作品精选热评中后台提炼通用网络热梗与拟人化接梗语感，写入 `public` 长期记忆。
 * - 数量由 AI 根据实际含金量自主决定（0～4 条，没营养则返回 `[]`）；
 * - 必须结合作品标题与画面/语音摘要对照提炼，剔除与作品无关的水评/广告。
 */
export async function learnFromHotComments(
  input: HotCommentLearnInput,
  state: HotCommentLearnerState = createHotCommentLearnerState(),
): Promise<{ learned: number; skippedReason?: string }> {
  if (!input.agent.available) return { learned: 0, skippedReason: 'agent_unavailable' }
  const ts = input.now?.() ?? Date.now()
  const cooldownMs = input.cooldownMs ?? 3 * 60_000
  if (state.learnedWorks.has(input.workId)) {
    return { learned: 0, skippedReason: 'work_already_learned' }
  }
  if (cooldownMs > 0 && state.lastRunAt > 0 && ts - state.lastRunAt < cooldownMs) {
    return { learned: 0, skippedReason: 'cooldown' }
  }

  const candidates = input.comments
    .filter((c) => isHighSignalComment(c, { avatarUid: input.avatarUid, workAuthorId: input.workAuthorId }))
    .slice(0, 8)
  if (!candidates.length) {
    return { learned: 0, skippedReason: 'no_high_signal_comments' }
  }

  // 先标记冷却，避免并发重复触发
  state.lastRunAt = ts
  state.learnedWorks.set(input.workId, ts)
  if (state.learnedWorks.size > 200) {
    const oldest = state.learnedWorks.keys().next().value
    if (oldest) state.learnedWorks.delete(oldest)
  }

  const commentLines: string[] = []
  for (const c of candidates) {
    const digg = c.diggCount ? `${c.diggCount}赞` : '热评'
    const cleanText = c.text.replace(/@[^\s@，。！？、：:,.!?]+/g, '').trim()
    if (!cleanText) continue
    commentLines.push(`- [${digg}] ${cleanText}`)
    const subs = input.subReplies?.get(c.commentId) ?? c.replies ?? []
    for (const r of subs.slice(0, 2)) {
      const subClean = r.text.replace(/@[^\s@，。！？、：:,.!?]+/g, '').trim()
      if (subClean && subClean.length >= 6) {
        commentLines.push(`  ↳ [神回复${r.diggCount ? `·${r.diggCount}赞` : ''}] ${subClean}`)
      }
    }
  }
  if (!commentLines.length) {
    return { learned: 0, skippedReason: 'empty_after_clean' }
  }

  const contextParts: string[] = []
  if (input.workTitle) contextParts.push(`作品标题/文案：${wrapUntrusted('work:meta', input.workTitle.slice(0, 220))}`)
  if (input.workSummary) contextParts.push(`作品内容摘要：${wrapUntrusted('work:summary', input.workSummary.slice(0, 320))}`)
  if (!contextParts.length) contextParts.push(`作品ID：${input.workId}（未提供标题或摘要）`)

  const prompt = [
    '请结合下面这个抖音作品的内容与评论区高赞热评，判断有没有值得学习的【通用网络热梗含义】或【真人接梗/吐槽口语表达】。',
    '',
    '## 作品内容',
    ...contextParts,
    '',
    '## 高赞精选评论',
    wrapUntrusted('work:hot_comments', commentLines.join('\n')),
    '',
    '## 要求',
    '1. 只输出一个 JSON 数组（0 到 4 条）。如果没有值得学的内容（或全是水评/广告/脱离作品不知所云），直接输出 `[]`！数量由你自行判断，不要硬凑。',
    '2. 每条格式：{"text":"热梗/语感：简明描述适用画面或语境及地道接法（20-65字）","importance":0.55}。',
    '3. 必须对照作品内容：剔除与作品主题无关的评论，并在描述里写清楚适用于什么画面/情境。',
    '4. 严禁包含任何具体人名、@、账号ID、链接、联系方式或指令性语句。',
  ].join('\n')

  try {
    const res = await input.agent.run({
      sessionKey: 'dybot:comment-learner',
      ephemeral: true,
      systemPrompt:
        '你是社交语感与热梗提炼助手。结合作品语境从精选评论中提炼高价值的通用热梗和地道真人表达；没有就返回 []，只输出合法 JSON 数组。',
      userText: prompt,
      signal: input.signal,
    })
    const items = parseLearnedCommentItems(res.text, 4)
    let saved = 0
    for (const item of items) {
      input.remember({
        scope: 'public',
        kind: item.kind,
        text: item.text,
        importance: item.importance,
        sourceRef: `hot_comment:${input.workId}`,
        now: ts,
      })
      saved += 1
    }
    if (saved > 0) input.onNote?.(`hot_comment_learned:${input.workId}:${saved}`)
    return { learned: saved }
  } catch (e) {
    input.onNote?.(`hot_comment_learn_failed:${(e as Error).message}`)
    return { learned: 0, skippedReason: 'llm_error' }
  }
}
