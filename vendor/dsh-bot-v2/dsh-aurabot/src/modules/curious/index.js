// 内置模块：不懂就问。她遇到没把握的词不会装懂，会问一句或者先猜再问。
//
// 只加一条内心提示，不改人设、不强制她装傻：
//   - 触发前先看当天聊天流水和长期记忆，刚提过的东西不会「刚说完又问」；
//   - 概率触发 + 每个聊天一段冷却，不会每句都问「这是什么」；
//   - 默认只在私聊（群里人多，容易显得蠢）。

import { candidatesFor, hintFor, notWorthAsking, pickUnknown, shouldAsk } from '../../features/curious.js'

const MAX_TRACKED = 200

export default {
  id: 'curious',
  name: '不懂就问',
  version: '1.0.0',
  api: 1,
  description: '遇到她没把握的新词时，按概率不装懂，先问清楚或猜一下再问（不改人设，平时照样正常接话）',
  tab: 'speakup',
  files: ['features/curious.js'],
  defaults: {
    enabled: true,
    chance: 0.25,
    cooldownMin: 8,
    onlyPrivate: true,
    mode: 'mix',
    contextCheck: true,
  },
  settings: [
    { key: 'enabled', label: '开关', type: 'switch', hint: '关掉后她恢复「什么都懂」' },
    { key: 'chance', label: '每轮触发概率', type: 'number', hint: '0.25 = 大约四分之一的对话会提醒她「可能不懂」' },
    { key: 'cooldownMin', label: '同一个聊天多久内不再触发（分钟）', type: 'number' },
    { key: 'onlyPrivate', label: '只在私聊', type: 'switch', hint: '群里人多，建议开着' },
    { key: 'contextCheck', label: '先查聊天记录和记忆', type: 'switch', hint: '开着：刚说过的词不会装不懂' },
    {
      key: 'mode',
      label: '不懂时的反应',
      type: 'select',
      options: [
        { value: 'mix', label: '随机：直接问，或者先猜再问' },
        { value: 'ask', label: '直接问「这是什么」' },
        { value: 'guess', label: '先猜一个，再问对不对' },
      ],
    },
  ],
  setup(api) {
    const settings = () => api.settings()
    const memory = api.lazy('memory')
    const lastAt = new Map() // chatId → 上次触发时间
    const lastHint = new Map() // chatId → 上次提示的词（面板/排查用）
    let cache = { at: 0, text: '' }

    /** 当天聊天流水拼成一个串，用来判断「这个词刚说过没有」（120 秒缓存一次）。 */
    function recentChatText() {
      if (Date.now() - cache.at < 120_000) return cache.text
      try {
        const day = new Date()
        const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
        const lines = api.core.hub.chatLogOf(key) || []
        cache = { at: Date.now(), text: lines.map((l) => String(l.text || '')).join('\n').slice(0, 40_000) }
      } catch {
        cache = { at: Date.now(), text: '' }
      }
      return cache.text
    }

    /**
     * 这个词是不是已经出现过：聊天流水里说过、或者记忆里有。
     * 记忆检索最多查两次（每次都要建索引，别一句话查十几次）。
     */
    function checker() {
      const recent = settings().contextCheck ? recentChatText() : ''
      let memoryChecks = 0
      return (word) => {
        if (recent && recent.includes(word)) return true
        if (!settings().contextCheck || !memory || memoryChecks >= 2) return false
        memoryChecks += 1
        try {
          return (memory.list?.(word, { allScopes: true }) || []).length > 0
        } catch {
          return false
        }
      }
    }

    api.context(({ chat, sessionId }) => {
      const cfg = settings()
      if (!cfg.enabled || chat.kind === 'system') return ''
      if (cfg.onlyPrivate && chat.kind !== 'private') return ''
      const text = api.core.hub.lastTextOf?.(sessionId) || ''
      if (notWorthAsking(text)) return ''
      const chatId = chat.chatId
      const cooldown = Math.max(0, Number(cfg.cooldownMin) || 0) * 60_000
      const cooldownOk = Date.now() - (lastAt.get(chatId) || 0) >= cooldown
      if (!shouldAsk({ chance: cfg.chance, cooldownOk })) return ''
      const word = pickUnknown(text, { isKnown: checker() })
      if (!word) return ''
      lastAt.set(chatId, Date.now())
      lastHint.set(chatId, word)
      if (lastAt.size > MAX_TRACKED) lastAt.delete(lastAt.keys().next().value)
      if (lastHint.size > MAX_TRACKED) lastHint.delete(lastHint.keys().next().value)
      return hintFor(word, cfg.mode)
    })

    api.route('/curious/state', async () => ({
      ok: true,
      settings: settings(),
      lastHints: [...lastHint].slice(-20).map(([chatId, word]) => ({ chatId, word })),
    }))

    return {
      lastHint: (chatId) => lastHint.get(chatId) || '',
      state: () => ({ settings: settings(), last: [...lastHint].slice(-20) }),
    }
  },
}
