// 成长：她自己惦记什么、从外面学到了什么、从自己打出去的话里总结出什么。
//
// 和已有功能的边界：
// - 记忆（features/memory.js）记的是「发生过的事」，尤其是别人说过的话；
// - 成长记的是「她自己」：兴趣从哪来、外面读到的内容、以及她给自己的说话要求。
// 这里只有纯函数（合并、打分、去重、注入文案），读写文件和定时调度在 modules/growth/。

import { randomUUID } from 'node:crypto'
import { similarity } from './memory.js'

export const DAY_MS = 86_400_000

export const clamp01 = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Math.min(1, Math.max(0, Number(value))) : fallback)

/** 本地日期的 YYYY-MM-DD（和聊天流水的文件名一致）。 */
export function dayKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 从模型输出里取 JSON（对象或数组），取不到返回 fallback。 */
export function parseModelJson(out, fallback = null) {
  const m = String(out ?? '').match(/\{[\s\S]*\}|\[[\s\S]*\]/)
  if (!m) return fallback
  try {
    return JSON.parse(m[0])
  } catch {
    return fallback
  }
}

/** 话题规范化：去掉括号引号句末标点，压到 20 字，去掉空话。 */
export function normalizeTopic(raw) {
  const text = String(raw ?? '')
    .replace(/^(问题是|那就是|我想要?知道|好奇|想弄明白|查一下|了解一下)[:：，,\s]*/u, '')
    .replace(/[《》「」“”"'`。，,、；;：:！!？?（）()\[\]【】\n\r\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return [...text].slice(0, 20).join('').trim()
}

/** 权重按半衰期衰减：三周不碰就淡一半，但不会归零。 */
export function decayedWeight(weight, at, now = Date.now(), halfLifeDays = 21) {
  const w = clamp01(weight, 0)
  const from = Number.isFinite(Number(at)) ? Number(at) : now // at 可能是 0，别用 `||`
  const days = Math.max(0, (now - from) / DAY_MS)
  return w * Math.pow(0.5, days / Math.max(1, halfLifeDays))
}

/** 按现在的热度排序（不修改原数组）。 */
export function topInterests(list, now = Date.now(), limit = Infinity) {
  return (Array.isArray(list) ? list : [])
    .filter((item) => item && item.topic)
    .map((item) => ({ ...item, heat: decayedWeight(item.weight, item.at, now) }))
    .sort((a, b) => b.heat - a.heat || String(a.topic).localeCompare(String(b.topic)))
    .slice(0, limit)
}

/**
 * 合并一次观察：{ topic, weight } 或纯字符串。
 * 同一个话题不新增，只加热度——反复想起的事才留得下来；上限 cap 条。
 */
export function mergeInterests(list, incoming, now = Date.now(), { cap = 40 } = {}) {
  const out = (Array.isArray(list) ? list : []).map((item) => ({ ...item }))
  for (const raw of [].concat(incoming ?? [])) {
    const topic = normalizeTopic(typeof raw === 'string' ? raw : raw?.topic)
    if (!topic) continue
    const weight = clamp01(typeof raw === 'string' ? 0.4 : raw?.weight, 0.4) || 0.4
    const hit = out.find((item) => normalizeTopic(item.topic) === topic || similarity(String(item.topic || ''), topic) >= 0.8)
    if (hit) {
      hit.weight = clamp01(Number(hit.weight || 0.3) + weight * 0.5)
      hit.at = now
      hit.hits = Number(hit.hits || 1) + 1
    } else {
      out.push({ topic, weight, at: now, hits: 1 })
    }
  }
  // heat 是排序用的中间值，别写回存档
  return topInterests(out, now, cap).map(({ heat, ...item }) => item)
}

/** 清掉太淡、太旧、太多的兴趣。 */
export function pruneInterests(list, now = Date.now(), { cap = 40, floor = 0.12, maxAgeDays = 120 } = {}) {
  return topInterests(
    (Array.isArray(list) ? list : []).filter((item) => item && item.topic && now - Number(item.at || 0) <= maxAgeDays * DAY_MS),
    now,
    cap,
  ).filter((item) => item.heat >= floor).map(({ heat, ...item }) => item)
}

// ---------------- 自我复盘：她打出去的话有多「机械」 ----------------

const SERVICE_TONE = /首先|其次|综上所述|希望(对你|这些)?有(所)?帮助|作为(一个)?(AI|人工智能|语言模型|助手)|我这边|建议你|可以理解|总的来说|很高兴(为|能)/
const META_TALK = /严格来说|最合适的?(做法|回应)|我应该(只|先)|这个话题(已经)?(彻底)?聊完|盘算|让我想想|我该不该|要不要(回|说)/
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu

/** 去掉她消息里的标记（表情包、语音、@ 之类），只看真正打出去的字。 */
export function plainReply(text) {
  return String(text ?? '')
    .replace(/<[^>]{0,60}>/g, ' ')
    .replace(/\[[^\]]{0,16}\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 形式指标，不做价值判断。
 * 输出里有原始数字（给面板看）和 score（0~1，越高越像在背模板）。
 */
export function mechanicalReport(texts) {
  const list = (Array.isArray(texts) ? texts : []).map(plainReply).filter(Boolean).slice(0, 200)
  const count = list.length
  const empty = { count: 0, avgChars: 0, longRate: 0, lineRate: 0, questionRate: 0, emojiRate: 0, serviceRate: 0, metaRate: 0, repeatRate: 0, topOpeners: [], score: 0 }
  if (!count) return empty
  const lengths = list.map((text) => [...text].length)
  const avgChars = lengths.reduce((sum, n) => sum + n, 0) / count
  const longRate = lengths.filter((n) => n > 40).length / count
  const lineRate = list.filter((text) => text.includes('\n')).length / count
  const questionRate = list.filter((text) => /[？?]\s*$/.test(text) || /(吗|呢|嘛)\s*$/.test(text)).length / count
  const emojiRate = list.filter((text) => (text.match(EMOJI) || []).length >= 2).length / count
  const serviceRate = list.filter((text) => SERVICE_TONE.test(text)).length / count
  const metaRate = list.filter((text) => META_TALK.test(text)).length / count
  let repeated = 0
  for (let i = 0; i < list.length; i += 1) {
    if (list.slice(0, i).some((other) => similarity(other, list[i]) >= 0.8)) repeated += 1
  }
  const repeatRate = repeated / count
  const openers = new Map()
  for (const text of list) openers.set([...text].slice(0, 2).join(''), (openers.get([...text].slice(0, 2).join('')) || 0) + 1)
  const topOpeners = [...openers].sort((a, b) => b[1] - a[1]).slice(0, 3).filter(([, n]) => n > 1).map(([text, n]) => ({ text, n }))
  const score = clamp01(
    0.3 * Math.min(1, Math.max(0, (avgChars - 24) / 26)) +
      0.15 * longRate +
      0.15 * lineRate +
      0.15 * Math.max(serviceRate, metaRate) +
      0.1 * emojiRate +
      0.15 * repeatRate,
  )
  return {
    count,
    avgChars: Math.round(avgChars * 10) / 10,
    longRate: Math.round(longRate * 100) / 100,
    lineRate: Math.round(lineRate * 100) / 100,
    questionRate: Math.round(questionRate * 100) / 100,
    emojiRate: Math.round(emojiRate * 100) / 100,
    serviceRate: Math.round(serviceRate * 100) / 100,
    metaRate: Math.round(metaRate * 100) / 100,
    repeatRate: Math.round(repeatRate * 100) / 100,
    topOpeners,
    score: Math.round(score * 100) / 100,
  }
}

/**
 * 合并自我训练笔记：去重、新的在前、总量封顶。
 * incoming 可以是 [{ text, kind }] 或字符串数组。
 */
export function mergeLessons(list, incoming, now = Date.now(), { cap = 12 } = {}) {
  const out = (Array.isArray(list) ? list : []).map((item) => ({ ...item }))
  // 倒着 unshift：传进来的第一条（通常是最要紧的）最后插，位置就在最前
  for (const raw of [].concat(incoming ?? []).reverse()) {
    const text = String(typeof raw === 'string' ? raw : raw?.text ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60)
    if (!text) continue
    if (out.some((item) => similarity(String(item.text || ''), text) >= 0.6)) continue
    const kind = ['style', 'behavior', 'knowledge'].includes(raw?.kind) ? raw.kind : 'behavior'
    out.unshift({ id: randomUUID().slice(0, 8), text, kind, from: raw?.from || 'review', at: now })
  }
  return out.slice(0, cap)
}

/** 按字数预算拼上下文段落，别让注入把人设挤掉。 */
function fitParts(parts, maxChars) {
  const kept = []
  let used = 0
  for (const part of parts) {
    const line = String(part || '').trim()
    if (!line) continue
    if (used + line.length + 1 > maxChars) break
    kept.push(line)
    used += line.length + 1
  }
  return kept
}

/**
 * 写进上下文的她的内在状态。
 * 只放进「她自己的」内容：惦记的事、读到的东西、给自己的要求。
 */
export function growthContext({ interests = [], discoveries = [], lessons = [] } = {}, { now = Date.now(), maxChars = 420 } = {}) {
  const parts = []
  const topics = topInterests(interests, now, 3).filter((item) => item.heat >= 0.2).map((item) => item.topic)
  if (topics.length) parts.push(`你最近总惦记这些事：${topics.join('、')}`)
  const fresh = (Array.isArray(discoveries) ? discoveries : [])
    .filter((item) => item && item.gist && now - Number(item.at || 0) < 5 * DAY_MS)
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
    .slice(0, 2)
  for (const item of fresh) {
    const take = String(item.take || '').trim()
    parts.push(`你前阵子自己弄明白了：${String(item.gist).slice(0, 60)}${take ? `（你的想法：${take.slice(0, 40)}）` : ''}`)
  }
  const advice = (Array.isArray(lessons) ? lessons : []).slice(0, 4).map((item) => String(item?.text || '').trim()).filter(Boolean)
  if (advice.length) parts.push(`你给自己留过的话：${advice.join('；')}`)
  const kept = fitParts(parts, maxChars - 60)
  if (!kept.length) return ''
  return `${kept.join('\n')}\n（这些是你自己的东西，不是别人交代的任务。聊到了自然带出来，没聊到别硬提，也别报名目、别说「我最近学到」。）`
}

/** 挑一条还新鲜、还没分享过的见闻，给主动搭话当由头。 */
export function pickShare(discoveries, { now = Date.now(), maxAgeHours = 20 } = {}) {
  const limit = maxAgeHours * 3_600_000
  const usable = (Array.isArray(discoveries) ? discoveries : []).filter(
    (item) => item && !item.sharedAt && String(item.gist || '').trim() && now - Number(item.at || 0) <= limit,
  )
  if (!usable.length) return null
  usable.sort((a, b) => Number(b.score || 0) - Number(a.score || 0) || Number(b.at || 0) - Number(a.at || 0))
  return usable[0]
}

/** 见闻入库：同一条内容不重复记（换个来源也算同一条）。 */
export function addDiscovery(list, item, now = Date.now(), { cap = 60 } = {}) {
  const gist = String(item?.gist || '').trim().slice(0, 200)
  const topic = normalizeTopic(item?.topic)
  if (!gist || !topic) return { list: Array.isArray(list) ? list : [], added: false }
  const current = Array.isArray(list) ? list : []
  if (current.some((old) => similarity(String(old.gist || ''), gist) >= 0.65)) return { list: current, added: false }
  const entry = {
    id: randomUUID().slice(0, 8),
    topic,
    gist,
    take: String(item?.take || '').trim().slice(0, 60),
    source: String(item?.source || '').slice(0, 80),
    url: String(item?.url || '').slice(0, 300),
    score: clamp01(item?.score, 0.5),
    at: now,
  }
  return { list: [entry, ...current].slice(0, cap), added: true }
}

// ---------------- 自主活动：自己找点事做 ----------------
// 三类：带着兴趣去查（lookup）、去 B 站热门看看现在在玩什么梗（popular）、逛 V2EX 热帖（v2ex）。
// lookup 权重高一点：有具体兴趣时，比漫无目的地刷更像「她自己在想事」。

export const ACTIVITIES = ['lookup', 'popular', 'tieba']

/** 按权重挑一个这次要做的活动；全关掉返回空串。 */
export function pickActivity({ enabled = {}, random = Math.random } = {}) {
  const pool = []
  if (enabled.lookup !== false) pool.push('lookup', 'lookup')
  if (enabled.popular !== false) pool.push('popular')
  if (enabled.tieba !== false) pool.push('tieba', 'tieba') // 多逛逛搞笑吧
  if (!pool.length) return ''
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))]
}

/** B 站热门列表 → 她能看到的样子（标题 + UP 主 + 播放）。 */
export function digestPopular(list, limit = 5) {
  return (Array.isArray(list) ? list : []).slice(0, limit).map((v) => ({
    title: String(v?.title || '').slice(0, 60),
    author: String(v?.owner?.name || v?.author || '').slice(0, 20),
    play: Number(v?.stat?.view || v?.play) || 0,
    bvid: String(v?.bvid || ''),
  })).filter((v) => v.title && isEverydayTopic(v.title))
}


/**
 * 贴吧吧页上的帖子链接 → 标题 + 摘要。
 * 吧页的链接文字是好几行拼起来的（置顶/作者/日期/关注/正文片段），这里只挑出像标题的那几行。
 */
export function parseTiebaThreads(list, limit = 6) {
  const out = []
  const seen = new Set()
  const junk = (x) => /^(回复于|关注|收藏|分享)$/.test(x) || /^\d+$/.test(x) || /^\d{1,2}:\d{2}/.test(x) || /点击查看精彩视频|广告/.test(x)
  for (const item of Array.isArray(list) ? list : []) {
    const href = String(item?.href || item?.url || '')
    if (!/\/p\/\d+/.test(href)) continue
    const lines = String(item?.text || item?.title || '')
      .split(/\n+/)
      .map((x) => x.replace(/^置顶\s*/, '').trim())
      .filter(Boolean)
    // 吧页的链接文字是「作者 / 回复于日期 / 关注 / 标题 / 正文片段 / 回复数」，
    // 标题在「关注」后面；没有这一行（置顶帖）就取第一行。
    const followAt = lines.findIndex((x) => x === '关注')
    const startAt = followAt >= 0 ? followAt + 1 : 0
    const rest = lines.slice(startAt).filter((x) => !junk(x))
    const title = (rest[0] || '').slice(0, 60)
    const snippet = (rest[1] || '').replace(/\s+/g, ' ').slice(0, 80)
    if (!title || title.length < 4 || seen.has(title)) continue
    if (!isEverydayTopic(title) || (snippet && !isEverydayTopic(snippet))) continue
    seen.add(title)
    out.push({ title, snippet, url: href.split('?')[0] })
    if (out.length >= limit) break
  }
  return out
}

// ---------------- 只看普通人的日常 ----------------
// 她是个普通人，不是新闻客户端：时政、社会新闻、官方公告、平台治理这类内容一律不看不学。
const NOT_EVERYDAY = /(时政|政治|政府|国务院|人大|政协|党代会|官员|领导|主席|总书记|总理|外交|国防|军事|军队|战争|冲突|制裁|选举|政策|法规|条例|通报|警方|公安|法院|检察|判决|案件|反腐|落马|疫情|病毒|地震|洪水|事故|灾害|新闻|日报|晚报|央视|新华社|人民日报|观察者|环球时报|热搜|头条|官宣|声明|美国|俄罗斯|乌克兰|以色列|巴勒斯坦|伊朗|朝鲜|台湾|台独|港独|新疆|西藏|特朗普|拜登|普京|泽连斯基|吧务|吧规|公告|治理|清朗|抽奖|招募|活动|广告|福利)/

/** 这条内容是不是「普通人会聊的日常」（false = 新闻/政治/公告，别碰）。 */
export function isEverydayTopic(text) {
  const t = String(text || '')
  if (!t.trim()) return false
  return !NOT_EVERYDAY.test(t)
}

// 她爱逛这几个吧：弱智吧的抽象、碧蓝之海和动漫吧的日常、搞笑吧的段子、孙吧的网梗。
// 不按兴趣去别的吧乱逛——她不是搜索引擎，是个爱看乐子的普通人。
export const FUN_BARS = ['弱智', '碧蓝之海', '动漫', '搞笑', '孙笑川']

/** 挑一个这次要逛的吧：兴趣里正好提到哪个吧就优先那个，否则随机。 */
export function pickFunBar({ interests = [], random = Math.random, bars = FUN_BARS } = {}) {
  const list = (Array.isArray(bars) ? bars : FUN_BARS).filter(Boolean)
  if (!list.length) return ''
  const hit = list.find((bar) => (interests || []).some((topic) => String(topic).includes(bar)))
  if (hit) return hit
  return list[Math.min(list.length - 1, Math.floor(random() * list.length))]
}
