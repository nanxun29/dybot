// 自主：她自己对事的看法（opinions）和她自己想说的话（intents）。
//
// 这两样是「自主感」的骨架：
//   - 看法：不是对某个人的印象，而是她对某件事的判断，带依据；被新的事实说服会改，但不为讨好改；
//   - 议程：她自己攒下的「想问 / 想说」，主动搭话优先用它，没有就允许这轮不开口。

/** 把模型输出解析成看法；不合法的一律丢掉，绝不硬编。 */
export function parseOpinions(out) {
  const raw = String(out || '')
  const json = raw.match(/\[[\s\S]*\]/)
  if (!json) return []
  try {
    const arr = JSON.parse(json[0])
    return (Array.isArray(arr) ? arr : [])
      .map((x) => ({
        topic: String(x?.topic || '').trim().slice(0, 20),
        stance: String(x?.stance || '').trim().slice(0, 80),
        why: String(x?.why || '').trim().slice(0, 60),
      }))
      .filter((x) => x.topic && x.stance)
      .slice(0, 3)
  } catch {
    return []
  }
}

/** 把模型输出解析成她想说的话。 */
export function parseIntents(out) {
  const raw = String(out || '')
  const json = raw.match(/\[[\s\S]*\]/)
  if (!json) return []
  try {
    const arr = JSON.parse(json[0])
    return (Array.isArray(arr) ? arr : [])
      .map((x) => ({
        text: String(typeof x === 'string' ? x : x?.text || '').trim().slice(0, 60),
        kind: ['ask', 'say'].includes(x?.kind) ? x.kind : 'say',
      }))
      .filter((x) => x.text)
      .slice(0, 3)
  } catch {
    return []
  }
}

/** 同一个话题只留一条：新的覆盖旧的，旧的记下被改过（不删，能看见自己变了）。 */
export function mergeOpinions(list, incoming, now = Date.now()) {
  const out = [...(list || [])]
  for (const item of incoming || []) {
    const i = out.findIndex((x) => x.topic === item.topic)
    if (i >= 0) {
      if (out[i].stance === item.stance) {
        out[i].at = now // 还是这个看法：只是又确认了一次
        continue
      }
      out[i] = { ...item, at: now, revisedAt: now, was: out[i].stance }
    } else {
      out.push({ ...item, at: now })
    }
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 24)
}

/** 攒下的想法最多留几条，新的挤掉最老的。 */
export function mergeIntents(list, incoming, now = Date.now(), cap = 6) {
  const out = [...(list || [])]
  for (const item of incoming || []) {
    if (out.some((x) => x.text === item.text)) continue
    out.push({ ...item, id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, at: now })
  }
  return out.slice(-cap)
}

/** 给她看的那几行：最新的一两条看法 + 还没说出口的那件事。 */
export function agencyContext({ opinions = [], intents = [], maxOpinions = 2, maxChars = 320 } = {}) {
  const parts = []
  const ops = [...opinions].sort((a, b) => b.at - a.at).slice(0, maxOpinions)
  for (const o of ops) {
    parts.push(`你对「${o.topic}」的看法：${o.stance}${o.why ? `（因为${o.why}）` : ''}`)
  }
  const next = (intents || []).filter((x) => !x.usedAt).at(-1)
  if (next) parts.push(`你自己攒着想${next.kind === 'ask' ? '问' : '说'}的一件事：${next.text}（自然的时候提，别提「我之前记过」）`)
  if (!parts.length) return ''
  return ('（这些是你自己的，不是对方要求的：' + parts.join('；') + '。）').slice(0, maxChars)
}
