/**
 * AuraBot 风格回复解析器（对齐 vendor/dsh-bot-v2/dsh-aurabot/src/chat/reply.js）。
 *
 * 约定：
 * - 私信 / 群聊支持 `|||` 或逐行拆成多条短气泡，带真人发送节奏延迟；
 * - `<sticker:标签>` 自主触发表情包发送（仅表情包允许在正文中自主触发，普通图片绝不从正文自动触发）；
 * - `[沉默]` 或 `SKIP` 视为本次不回复；
 * - 公开评论区强制收敛为单条纯文本（洗掉 Markdown、`<think>` 与不支持的标签，保留抖音内置 `[笑哭]` 文字表情）。
 */

export const SILENCE = '[沉默]'

export interface ReplyItem {
  kind: 'text' | 'sticker'
  value: string
}

export interface ParsedReply {
  silent: boolean
  items: ReplyItem[]
}

/** 剥离模型思考标签、分析前缀、Markdown 痕迹与末尾括号元说明。 */
export function stripMarkdown(raw: string): string {
  let s = String(raw ?? '').replace(/\r\n/g, '\n')
  s = s.replace(/<(?:think|reasoning)>[\s\S]*?<\/(?:think|reasoning)>/gi, '')
  s = s.replace(/<\/(?:think|reasoning)>/gi, '')
  s = s.trim()
  if (!s) return ''

  // 若模型偶发输出「分析...\n回帖：\n> 正文\n（说明：...）」，仅提取正文段
  const replyHeader = /(?:^|\n)[ \t]*(?:回帖|回复|回复内容|评论回复|最终回复|正式回复)[ \t]*[:：][ \t]*\n?([\s\S]+)$/
  const headerMatch = s.match(replyHeader)
  if (headerMatch && headerMatch[1].trim()) {
    s = headerMatch[1].trim()
  }

  // 去掉末尾独立成段的括号元说明
  const paragraphs = s.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
  while (
    paragraphs.length > 1 &&
    /^[（(]\s*(?:说明|注|备注|提示|附注)\s*[:：]/.test(paragraphs[paragraphs.length - 1])
  ) {
    paragraphs.pop()
  }
  while (
    paragraphs.length > 1 &&
    /^(?:如果对方后续|若对方后续|后续如果对方)/.test(paragraphs[paragraphs.length - 1])
  ) {
    paragraphs.pop()
  }
  s = paragraphs.join('\n\n')

  // 清除 Markdown 格式（保留 <sticker:...> 供上层切分，清除任意 Markdown 图片链接以免乱发普通图）
  s = s
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/!\[[^\]]*\]\([^)\s]+\)/g, '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 $2')
    .replace(/&&[^&\n]{1,20}&&/g, '')
    .replace(/<(?:at|reply)\s*[:：]?\s*\/?>/gi, '')
    .replace(/([\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}])\1+/gu, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  // 若整段被同一对引号包裹则剥除
  const pairs: Array<[string, string]> = [
    ['“', '”'],
    ['「', '」'],
    ['"', '"'],
  ]
  for (const [open, close] of pairs) {
    if (s.startsWith(open) && s.endsWith(close) && s.length >= 2) {
      const inner = s.slice(open.length, s.length - close.length).trim()
      if (inner && !inner.includes(close)) {
        s = inner
        break
      }
    }
  }

  return s.replace(/\s*[（(]\s*(?:说明|注|备注)\s*[:：][^）)]*[）)]\s*$/g, '').trim()
}

export function isSilence(text: string): boolean {
  const t = String(text ?? '').trim()
  return (
    t === '' ||
    t === SILENCE ||
    t === '［沉默］' ||
    t === '(沉默)' ||
    t === '（沉默）' ||
    /^SKIP$/i.test(t)
  )
}

const MAX_ONE_BUBBLE = 28

function splitLines(text: string): string[] {
  const t = text.trim()
  if (!t) return []
  if (t.length > 240) return [t]
  const lines = t
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (lines.length <= 1) return splitSentences(t)
  const listy = lines.filter((l) => /^(\d+[.、)]|[-*•·])/.test(l)).length
  if (listy >= Math.ceil(lines.length / 2)) return [t]
  return lines.flatMap((line) => splitSentences(line))
}

function splitSentences(t: string): string[] {
  if ([...t].length <= MAX_ONE_BUBBLE) return [t]
  const parts = t
    .split(/(?<=[。！？!?…~～；;])/)
    .map((s) => s.trim())
    .filter(Boolean)
  const merged: string[] = []
  for (const c of parts.length ? parts : [t]) {
    const last = merged[merged.length - 1]
    if (last !== undefined && [...c].length < 5) {
      merged[merged.length - 1] = last + c
    } else if (last !== undefined && [...last].length + [...c].length <= MAX_ONE_BUBBLE) {
      merged[merged.length - 1] = last + c
    } else {
      merged.push(c)
    }
  }
  return merged
}

function capBubbles(items: ReplyItem[], maxTexts: number): ReplyItem[] {
  const texts = items.filter((i) => i.kind === 'text')
  if (texts.length <= maxTexts) return items
  const keep = new Set(texts.slice(0, maxTexts - 1))
  const tail = texts.slice(maxTexts - 1)
  const merged: ReplyItem = { kind: 'text', value: tail.map((t) => t.value).join('\n') }
  const out: ReplyItem[] = []
  let placed = false
  for (const it of items) {
    if (it.kind !== 'text' || keep.has(it)) out.push(it)
    else if (!placed) {
      out.push(merged)
      placed = true
    }
  }
  return out
}

/**
 * 解析模型回复为出站序列。
 * - `comment`：强制单条纯文本（移除 `<sticker:...>` 标签）
 * - `dm` / `group`：支持 `|||`、逐行短气泡与 `<sticker:标签>`（群聊最多 3 条文本气泡，私信最多 5 条）
 */
export function parseReply(rawText: string, surface: 'dm' | 'group' | 'comment' = 'dm'): ParsedReply {
  const cleaned = stripMarkdown(rawText)
  if (isSilence(cleaned)) return { silent: true, items: [] }

  if (surface === 'comment') {
    const text = cleaned
      .replace(/<sticker:[^>]+?>(?:\s*<\/sticker>)?/gi, '')
      .replace(/\s*\|\|\|\s*/g, ' ')
      .replace(/\n+/g, ' ')
      .trim()
    return isSilence(text) ? { silent: true, items: [] } : { silent: false, items: [{ kind: 'text', value: text }] }
  }

  const items: ReplyItem[] = []
  const stickerRe = /<sticker:([^>]+?)>(?:\s*<\/sticker>)?/gi
  for (const bubble of cleaned.split('|||')) {
    const part = bubble.trim()
    if (!part) continue
    let last = 0
    let m: RegExpExecArray | null
    stickerRe.lastIndex = 0
    while ((m = stickerRe.exec(part)) !== null) {
      const before = part.slice(last, m.index).trim()
      for (const seg of splitLines(before)) items.push({ kind: 'text', value: seg })
      const tag = m[1].trim()
      if (tag) items.push({ kind: 'sticker', value: tag })
      last = stickerRe.lastIndex
    }
    const rest = part.slice(last).trim()
    for (const seg of splitLines(rest)) items.push({ kind: 'text', value: seg })
  }

  if (!items.length) return { silent: true, items: [] }
  // 每轮最多发 1 张表情包，防止连刷表情
  let stickerSeen = false
  const deduped = items.filter((it) => {
    if (it.kind !== 'sticker') return true
    if (stickerSeen) return false
    stickerSeen = true
    return true
  })
  return { silent: false, items: capBubbles(deduped, surface === 'group' ? 3 : 5) }
}

/** 两条气泡之间的自然打字节奏延迟（ms）。 */
export function bubbleDelayMs(nextText: string): number {
  const len = [...String(nextText || '')].length
  return Math.min(2400, Math.max(450, 400 + len * 45))
}
