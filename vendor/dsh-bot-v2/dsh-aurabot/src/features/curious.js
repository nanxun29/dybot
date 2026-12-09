// 不懂就问：她自己判断「这个词我其实没把握」，然后不装懂。
//
// 只做两件纯的事：
//   1. 从对方那句话里挑出「可能是新东西」的词（二元/三元字组，去掉口头语）；
//   2. 决定这一次要不要露怯（概率 + 冷却），以及说什么样的内心提示。
// 「是不是真的新」要查记忆和当天流水，那部分在 modules/curious 里做。

// 这些词组出来多半是语气和套话，不是「新东西」
const STOP_WORDS = new Set(
  (
    '什么 怎么 为什么 这个 那个 知道 觉得 可以 是不是 今天 现在 刚刚 我们 你们 他们 一个 这种 那种 就是 不是 没有 ' +
    '还是 然后 真的 有点 感觉 好像 东西 事情 问题 意思 时候 如果 因为 所以 但是 而且 这样 那样 一下 其实 应该 ' +
    '可能 需要 说的 什么 怎么 为什么 是什么 什么是 到底 你知道 能不能 怎么样 什么样 请问 帮我 告诉 觉得 干嘛 咋样'
  ).split(/\s+/),
)

const GREETING = /^(在吗|在不在|早上好|早安|午安|晚安|你好|哈喽|hello|hi|嗨|睡了|醒了|吃了吗|在干嘛|忙吗|想你|抱抱)[。！!？?~～…\s]*$/i
// 寒暄里的词不算「新东西」
const GREETING_WORDS = new Set(['在吗', '在不在', '晚安', '早安', '午安', '早上好', '你好', '哈喽', '抱抱', '想你', '醒了', '睡了', '在干嘛', '忙吗', '吃了吗'])

/** 从一句话里挑候选词：英文整词 + 中文 2~4 字组，去掉口头语，最多 12 个。 */
export function candidatesFor(text) {
  const raw = String(text || '').toLowerCase().slice(0, 200)
  const out = new Set()
  for (const m of raw.matchAll(/[a-z][a-z0-9_-]{2,}/g) || []) out.add(m[0])
  for (const run of raw.match(/[\u4e00-\u9fff]+/g) || []) {
    for (const n of [4, 3, 2]) {
      for (let i = 0; i + n <= run.length; i += 1) {
        const word = run.slice(i, i + n)
        if (STOP_WORDS.has(word) || GREETING_WORDS.has(word)) continue
        if (n === 2 && STOP_WORDS.has(word[0]) && STOP_WORDS.has(word[1])) continue
        out.add(word)
      }
    }
  }
  // 长的更像一个「东西」，先看长的
  return [...out].sort((a, b) => b.length - a.length).slice(0, 12)
}

/** 这句话本身就没什么可问的（招呼、寒暄、太短）。 */
export function notWorthAsking(text) {
  const t = String(text || '').trim()
  if ([...t].length < 6) return true
  if (GREETING.test(t)) return true
  if (!candidatesFor(t).length) return true
  return false
}

/**
 * 挑一个「可能不懂」的词。
 * @param {string} text 对方这句话
 * @param {{known?:Set<string>|string[], isKnown?:(word:string)=>boolean, maxLength?:number}} o
 *   known：已经确定出现过的词；isKnown：现查一次（比如记忆库），返回 true 表示不算新
 */
export function pickUnknown(text, { known = [], isKnown = null, maxLength = 12 } = {}) {
  const seen = known instanceof Set ? known : new Set(known)
  for (const word of candidatesFor(text)) {
    if ([...word].length > maxLength) continue
    if (seen.has(word)) continue
    // isKnown 用来查记忆：命中的算「已经听过」，接着看下一个词
    if (isKnown && isKnown(word)) continue
    return word
  }
  return ''
}

/** 这次要不要露怯：概率 + 冷却（冷却由调用方按聊天记录）。 */
export function shouldAsk({ chance = 0.25, cooldownOk = true, random = Math.random } = {}) {
  if (!cooldownOk) return false
  const p = Math.max(0, Math.min(1, Number(chance) || 0))
  return random() < p
}

/** 内心提示：只提醒「你其实不确定」，不许她念百科，也不许她编。 */
export function hintFor(word, mode = 'mix') {
  const target = String(word || '').trim()
  if (!target) return ''
  const tail = {
    ask: '直接问对方这是什么、从哪听的，别装懂，也别猜。',
    guess: '先按你自己的理解猜一个，再问对方是不是这个意思；猜错也没关系。',
    mix: '直接问一句这是什么，或者先猜一下再问对不对。别装懂，也别念百科。',
  }[mode] || '直接问一句这是什么，或者先猜一下再问对不对。别装懂，也别念百科。'
  return `（对方刚才提到「${target}」，你其实没把握这是什么。${tail}如果对方解释了，接着聊就行，别复述定义。）`
}
