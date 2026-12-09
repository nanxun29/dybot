/**
 * WS URL 分类：**启发式**，不是协议事实。
 * 抖音的真实端点需靠 probes/ws-coverage 实测校正；在此之前，
 * 未命中的一律归 unknown，不允许猜成 dm 去驱动业务。
 */
export type WsChannel = 'dm' | 'group' | 'comment' | 'notify' | 'unknown'

interface Rule {
  channel: WsChannel
  test: RegExp
  note: string
}

const RULES: Rule[] = [
  { channel: 'comment', test: /\/(comment|aweme\/comment)/i, note: '评论接口' },
  { channel: 'dm', test: /\/(im|message|chat|conversation)/i, note: '私信/会话' },
  { channel: 'group', test: /\b(group|fansclub|room)\b/i, note: '群聊/房间' },
  { channel: 'notify', test: /\/(notice|notify|notification)/i, note: '通知' },
]

export function classifyWsUrl(url: string): { channel: WsChannel; matched?: string; confidence: 'heuristic' } {
  for (const r of RULES) {
    if (r.test.test(url)) return { channel: r.channel, matched: r.note, confidence: 'heuristic' }
  }
  return { channel: 'unknown', confidence: 'heuristic' }
}

export function isDouyinUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.hostname === 'douyin.com' || u.hostname.endsWith('.douyin.com')
  } catch {
    return false
  }
}
