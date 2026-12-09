// 把模型的一轮回复拆成要发到 QQ 的「一条条消息」。
//
// 模型输出约定（写在人格卡里）：
//   - `|||` 分隔多条气泡
//   - `<voice>…</voice>` 包住的内容发成语音
//   - `<sticker:标签>` 发一张表情（可写 `<sticker:标签></sticker>`）
//   - `<poke>` = 戳一戳对方
//   - `<reply:编号>` 写在某句前面 = 这句以「引用回复」发出（群聊里引用提示词中带编号的那条消息）
//   - 整轮只输出 `[沉默]`（或空）= 这次不说话（群聊插话用）
// 另外顺手把模型偶尔漏出来的 Markdown 洗掉——QQ 不渲染 Markdown。

import { scrubOutbound } from '../features/eraser.js'

export const SILENCE = '[沉默]'

/** 去掉 Markdown 痕迹，保留文字本身。 */
export function stripMarkdown(text) {
  return String(text || '')
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 $2')
    // 模型偶尔把表情/分类标记当文字打出来，QQ 上就是一堆奇怪的符号
    .replace(/&&[^&\n]{1,20}&&/g, '')
    .replace(/\[(?:sticker|语音|图片|表情)\]/gi, '')
    // 写坏的 @ / 引用标签（没有 QQ 号、没有编号）直接去掉，别当字发
    .replace(/<at\s*[:：]?\s*\/?>/gi, '')
    .replace(/<reply\s*[:：]?\s*\/?>/gi, '')
    // 同一个表情连打三个也不像真人
    .replace(/([\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}])\1+/gu, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 是不是「这次不说话」。 */
export function isSilence(text) {
  const t = String(text || '').trim()
  return t === '' || t === SILENCE || t === '［沉默］' || t === '(沉默)' || t === '（沉默）'
}

/**
 * 解析一轮回复。
 * @param {string} text 模型这一轮的最终正文
 * @returns {{silent: boolean, items: Array<{kind:'text'|'voice'|'sticker'|'image', value:string, replyTo?:string}>}}
 */
export function parseReply(text) {
  const raw = String(text || '').trim()
  if (isSilence(raw)) return { silent: true, items: [] }
  const items = []
  let replyTo = '' // 等着挂到下一条气泡上的「引用回复」编号
  const attach = (from) => {
    if (replyTo && items.length > from) {
      items[from].replyTo = replyTo
      replyTo = ''
    }
  }
  for (const bubble of raw.split('|||')) {
    const part = bubble.trim()
    if (!part) continue
    // 依次切出 reply / voice / sticker / markdown 图片，其余是文字
    const re = /<poke\s*\/?>|<reply:\s*(\d+)\s*>|<voice>([\s\S]*?)<\/voice>|<sticker:([^>]+?)>(?:\s*<\/sticker>)?|!\[[^\]]*\]\(\s*([^)\s]+)\s*\)/g
    let last = 0
    let m
    while ((m = re.exec(part)) !== null) {
      let from = items.length
      pushText(items, part.slice(last, m.index))
      attach(from)
      from = items.length
      if (m[0].startsWith('<poke')) {
        if (!items.some((i) => i.kind === 'poke')) items.push({ kind: 'poke', value: '' })
      } else if (m[1] !== undefined) {
        replyTo = m[1]
      } else if (m[2] !== undefined) {
        const v = stripMarkdown(m[2])
        if (v) items.push({ kind: 'voice', value: v })
      } else if (m[3] !== undefined) {
        const v = m[3].trim()
        if (v) items.push({ kind: 'sticker', value: v })
      } else if (m[4] !== undefined) {
        items.push({ kind: 'image', value: m[4] })
      }
      attach(from)
      last = re.lastIndex
    }
    const from = items.length
    pushText(items, part.slice(last))
    attach(from)
  }
  // 一轮最多引用一次，多的去掉（大多数时候正常发就好）
  let quoted = false
  for (const it of items) {
    if (!it.replyTo) continue
    if (quoted) delete it.replyTo
    quoted = true
  }
  if (items.length === 0) return { silent: true, items: [] }
  return { silent: false, items: capBubbles(items) }
}

const MAX_BUBBLES = 5
const MAX_GROUP_TEXT_CHARS = 6000

/** 群消息最多三项：压合文本但不删媒体；媒体自身超限时保留全部媒体并允许超三项。 */
export function capGroupReplyItems(items) {
  if (items.length <= 3) return items
  const textItems = items.filter((item) => item.kind === 'text')
  if (textItems.length === items.length) {
    const out = [...items]
    while (out.length > 3) {
      const merged = `${out[0].value}\n${out[1].value}`
      out.splice(0, 2, { ...out[0], value: Array.from(merged).slice(0, MAX_GROUP_TEXT_CHARS).join('') })
    }
    return out
  }
  if (textItems.length < 2) return items
  const mergedText = Array.from(textItems.map((item) => item.value).join('\n')).slice(0, MAX_GROUP_TEXT_CHARS).join('')
  const firstText = items.findIndex((item) => item.kind === 'text')
  let placed = false
  return items.flatMap((item, index) => {
    if (item.kind !== 'text') return [item]
    if (index === firstText && !placed) { placed = true; return [{ ...item, value: mergedText }] }
    return []
  })
}

/** 文字气泡最多 5 条，多出来的并进最后一条（防止刷屏）。 */
function capBubbles(items) {
  const texts = items.filter((i) => i.kind === 'text')
  if (texts.length <= MAX_BUBBLES) return items
  const keep = new Set(texts.slice(0, MAX_BUBBLES - 1))
  const tail = texts.slice(MAX_BUBBLES - 1)
  const merged = { kind: 'text', value: tail.map((t) => t.value).join('\n') }
  const out = []
  let placed = false
  for (const it of items) {
    if (it.kind !== 'text' || keep.has(it)) out.push(it)
    else if (!placed) { out.push(merged); placed = true }
  }
  return out
}

/**
 * 一段文字拆成几条气泡：真人打字是一行一条发出去的。
 * 有代码块、或者是长篇内容（比如帮主人查东西的结果）就整段发，不拆。
 */
export function splitLines(text) {
  const t = String(text || '').trim()
  if (!t) return []
  if (t.includes('```') || t.length > 240) return [t]
  const lines = t.split(/\n+/).map((s) => s.trim()).filter(Boolean)
  if (lines.length <= 1) return splitSentences(t)
  // 像列表 / 步骤的多行内容（一大半以数字或符号开头）也整段发
  const listy = lines.filter((l) => /^(\d+[.、)]|[-*•·])/.test(l)).length
  if (listy >= Math.ceil(lines.length / 2)) return [t]
  return lines.flatMap((line) => splitSentences(line))
}

// 一句话超过这个长度就不像一个真人随手打的，按句子拆成连发的几条
// （20 字上下是真人打字的常态；这里给一点余量，26 是"开始显得像文章"的门槛）
const MAX_ONE_BUBBLE = 26
const MAX_SENTENCE_BUBBLES = 6

/** 没有换行的一整段：太长就按句子拆，单句还长就在逗号处喘口气（真人不发长段）。 */
function splitSentences(t) {
  if ([...t].length <= MAX_ONE_BUBBLE) return [t]
  const parts = t.split(/(?<=[。！？!?…~～；;])/).map((s) => s.trim()).filter(Boolean)
  const chunks = []
  for (const part of parts.length ? parts : [t]) chunks.push(...splitLongPart(part))
  // 太短的碎片（「嗯」「啊」）粘回上一条，别拆得稀碎
  const merged = []
  for (const c of chunks) {
    const last = merged[merged.length - 1]
    if (last !== undefined && [...c].length < 5) merged[merged.length - 1] = last + c
    else if (last !== undefined && [...last].length + [...c].length <= MAX_ONE_BUBBLE) merged[merged.length - 1] = last + c
    else merged.push(c)
  }
  if (merged.length <= MAX_SENTENCE_BUBBLES) return merged
  // 还是太多：按总字数均分回几条，别让一条气泡长回去
  const total = [...merged.join('')].length
  return packInto(merged.join(' '), MAX_SENTENCE_BUBBLES, Math.ceil(total / MAX_SENTENCE_BUBBLES))
}

/** 一句太长：优先在逗号/顿号处断开，尽量贴近 20 来字一条。 */
function splitLongPart(text) {
  const out = []
  let rest = String(text)
  while ([...rest].length > MAX_ONE_BUBBLE) {
    // 只在「不超过上限」的范围内找断点，别为了找逗号把一条撑到 30 多字
    const head = [...rest].slice(0, MAX_ONE_BUBBLE).join('')
    const breakpoints = [...head.matchAll(/[，,、：:]/g)].map((m) => m.index).filter((i) => i >= 8)
    const cut = breakpoints.length ? breakpoints[breakpoints.length - 1] : -1
    if (cut > 0) {
      out.push(rest.slice(0, cut).trim()) // 断开处的逗号不带
      rest = rest.slice(cut + 1).trim()
    } else {
      const hard = [...rest].slice(0, MAX_ONE_BUBBLE).join('')
      out.push(hard)
      rest = [...rest].slice(MAX_ONE_BUBBLE).join('')
    }
  }
  if (rest.trim()) out.push(rest.trim())
  return out.filter(Boolean)
}

/** 把一整段按字数上限切成 n 条，尽量在标点处断。 */
function packInto(text, count, maxChars) {
  const pieces = splitLongPart(String(text).replace(/\s+/g, ' '))
  if (pieces.length <= count) return pieces
  const out = Array.from({ length: count }, () => '')
  const per = Math.ceil([...text].length / count)
  let index = 0
  for (const piece of pieces) {
    while (index < count - 1 && [...out[index]].length + [...piece].length > per) index += 1
    out[index] = out[index] ? `${out[index]} ${piece}` : piece
  }
  return out.filter(Boolean).map((x) => ([...x].length > maxChars ? [...x].slice(0, maxChars).join('') : x))
}

function pushText(items, s) {
  // 出站橡皮擦：先擦掉 AI 味 / 假装有感官的句子，再洗 Markdown、拆气泡
  const t = stripMarkdown(scrubOutbound(String(s || '').replace(/<\/?reply[^>]*>/g, '')))
  if (!t || isSilence(t)) return
  for (const line of splitLines(t)) if (!isSilence(line)) items.push({ kind: 'text', value: line })
}

/** 对方是不是明确要她发语音（「用语音说」「发个语音」「语音回我」……）。 */
export function wantsVoice(text) {
  const t = String(text || '')
  if (t.includes('不要语音') || t.includes('别发语音')) return false
  return /(用|发|来|给我|录)[^，。？！\n]{0,4}语音|语音[^，。？！\n]{0,4}(说|发|讲|回|念|唱)/.test(t)
}

/**
 * 发下一条之前停多久（毫秒）：按「打字速度」算——下一条越长停越久，再加一点随机抖动。
 * @param {string} [next] 下一条要发的内容
 */
export function bubbleDelay(next = '', rand = Math.random) {
  if (typeof next === 'function') { rand = next; next = '' }
  const len = String(next || '').length
  const typing = 350 + len * 110 // 大约每秒 9 个字
  return Math.round(Math.min(4500, Math.max(700, typing)) * (0.8 + rand() * 0.5))
}
