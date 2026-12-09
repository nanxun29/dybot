// 口癖刹车：她最容易机械化成「回应一句 + 反问一句 + 挂个表情」。
// 这里只做纯判断，实际注入/删除表情在模块里。

/** 这句话是不是又在反问：只看最后一个逗号/句号之后的那一小段。 */
const ASK_WORD = /(咋|啥|什么|多少|谁|是不是|要不要|行不行|好不好|吃了没|在不在)/
const ASK_TAIL = /(吗|呢|么|没|不|嘛)\s*$/
// 「我哪好意思用」「我哪敢」这种是反问语气但不是在问她，别误判
const NOT_ASK = /哪(好意思|敢|能|有|知道|怕|来的)/

export function isAsking(text) {
  const raw = String(text || '').replace(/<[^>]+>/g, '').trim()
  if (!raw) return false
  const seg = raw.split(/[\n。！!…~；;，,]/).map((s) => s.trim()).filter(Boolean).pop() || ''
  if (!seg) return false
  if (NOT_ASK.test(seg)) return false
  return /[？?]/.test(seg) || ASK_TAIL.test(seg) || ASK_WORD.test(seg)
}

/** 连着几句都在反问。 */
export function askStreak(recent, n = 2) {
  const list = (recent || []).slice(-n)
  return list.length === n && list.every((x) => isAsking(typeof x === 'string' ? x : x && x.text))
}

/** 连着几条都挂了表情。 */
export function stickerStreak(recent, n = 2) {
  const list = (recent || []).slice(-n)
  return list.length === n && list.every((x) => Boolean(x && x.sticker))
}

/**
 * 这一轮要不要给她一句提醒。只提醒一件事，多了就成新口癖。
 * @returns {string} 空串 = 不提醒
 */
export function ticHint({ recent = [], lastLen = 0 } = {}) {
  if (askStreak(recent, 2)) return '（你刚连着两句都在反问，这一句别再问了：直接说你怎么看，或者只回一句短的。）'
  if (lastLen > 45) return '（上一条有点长。这一句短点，十来字就够。）'
  return ''
}

/** 这一轮的表情要不要扣掉（刚连着挂过就不挂）。 */
export function shouldDropSticker(recent, gap = 2) {
  return stickerStreak(recent, gap)
}
