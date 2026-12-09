// 内置模块：自主（立场 + 议程）。
//
// 她不是一个只回答问题的程序，得有两样自己的东西：
//   1) 对事的看法：从真实聊天里长出来，带依据；被说服会改，但不会为了让人高兴改；
//   2) 自己想做的事：攒一句「想问 / 想说」，主动找主人时优先用它——没有就允许这轮不开口。
// 两样都会悄悄进上下文；主动搭话从她自己的议程里取由头（见 modules/speakup）。

import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { agencyContext, mergeIntents, mergeOpinions, parseIntents, parseOpinions } from '../../features/agency.js'

const MAX_OPINIONS = 24
const MAX_INTENTS = 6

const emptyState = () => ({ version: 1, opinions: [], intents: [], lastThinkAt: 0, lastThinkDay: '' })

export default {
  id: 'agency',
  name: '自主',
  version: '1.0.0',
  api: 1,
  description: '她有自己的看法和议程：会不同意，也会自己攒着话想跟你说',
  tab: 'speakup',
  files: ['features/agency.js'],
  defaults: {
    enabled: true,
    thinkEveryHours: 6,
    maxOpinions: 2,
    useForSpeakUp: true,
  },
  settings: [
    { key: 'enabled', label: '开关', type: 'switch', hint: '关掉后她只剩被动应答' },
    { key: 'thinkEveryHours', label: '多久整理一次自己的想法（小时）', type: 'number', hint: '默认 6；太勤会多花模型额度' },
    { key: 'maxOpinions', label: '每轮带几条看法', type: 'number', hint: '默认 2，多了会像在念清单' },
    { key: 'useForSpeakUp', label: '主动搭话用她自己的议程', type: 'switch', hint: '开着：由头来自她攒下的话；关掉：用回随机由头' },
  ],
  setup(api) {
    const file = api.dataDir('agency.json')
    let state = emptyState()
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      state = { ...emptyState(), ...raw, opinions: Array.isArray(raw.opinions) ? raw.opinions : [], intents: Array.isArray(raw.intents) ? raw.intents : [] }
    } catch {}
    const settings = () => api.settings()
    let busy = false
    let reserved = null // 已经交给主动搭话、还没说出口的那条

    const persist = () => {
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(state))
      renameSync(tmp, file)
    }

    /** 最近聊了什么（今天的流水），用来长出看法和议程。 */
    function recentText() {
      try {
        const d = new Date()
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        const lines = api.core.hub.chatLogOf(key) || []
        return lines.slice(-120).map((l) => `${l.who === 'bot' ? '我' : l.who || '对方'}：${String(l.text || '').slice(0, 120)}`).join('\n').slice(-4000)
      } catch {
        return ''
      }
    }

    /** 想一会儿：从真实聊天里提炼「我现在的看法」和「我想说的话」。 */
    async function think(reason = '定时') {
      if (busy || !settings().enabled) return { ok: false, message: '这轮不用想' }
      const text = recentText()
      if (text.length < 200) return { ok: false, message: '聊得太少，先不总结' }
      busy = true
      try {
        const out = await api.ask({
          system:
            '你在整理自己的想法。基于下面的真实聊天，做两件事：\n'
            + '1) 挑 1~2 件你真的有判断的事，写你现在的看法（不是评价谁，是对事）；\n'
            + '2) 写 1~2 件你自己想问或想说的（具体，别写成「关心一下对方近况」这种空话）。\n'
            + '只依据聊天里真实出现过的内容，不要编经历、不要写「应该」「可能」。\n'
            + '只输出 JSON：{"opinions":[{"topic":"话题","stance":"我的看法","why":"依据"}],"intents":[{"text":"我想说的","kind":"ask|say"}]}',
          text,
          maxTokens: 600,
          temperature: 0.6,
        })
        const raw = String(out || '')
        const body = raw.match(/\{[\s\S]*\}/)
        let parsed = {}
        try { parsed = body ? JSON.parse(body[0]) : {} } catch {}
        const ops = parseOpinions(JSON.stringify(parsed.opinions || []))
        const ints = parseIntents(JSON.stringify(parsed.intents || []))
        if (ops.length) state.opinions = mergeOpinions(state.opinions, ops)
        if (ints.length) {
          state.intents = mergeIntents(state.intents, ints, Date.now(), MAX_INTENTS)
          reserved = null
        }
        state.opinions = state.opinions.slice(0, MAX_OPINIONS)
        state.lastThinkAt = Date.now()
        state.lastThinkDay = new Date().toDateString()
        persist()
        api.log.info(`整理了自己的想法（${reason}）：看法 ${state.opinions.length} 条，议程 ${state.intents.length} 条`)
        return { ok: true, message: `看法 ${ops.length} 条、议程 ${ints.length} 条`, opinions: ops, intents: ints }
      } catch (error) {
        api.log.warn('整理想法出错：', error.message)
        return { ok: false, message: error.message }
      } finally {
        busy = false
      }
    }

    // 定时想一想（只在有人聊过之后，别空转）
    api.every(60_000, () => {
      const cfg = settings()
      if (!cfg.enabled) return
      const gap = Math.max(1, Number(cfg.thinkEveryHours) || 6) * 3_600_000
      if (Date.now() - (state.lastThinkAt || 0) < gap) return
      if (state.lastThinkDay === new Date().toDateString()) return
      think('定时').catch(() => {})
    }, '自主：整理想法')

    // 她可以自己记一条看法/攒一件事（真正自主的部分：她自己决定留下什么）
    api.tool(({ chat }) => {
      if (!settings().enabled || chat.kind === 'system') return []
      return [
        api.defineTool({
          name: 'note_opinion',
          description: '记下你自己对某件事的看法（不是对某个人的评价）。看法和对方说的不一样时，也可以照实记。',
          properties: {
            topic: { type: 'string', description: '话题，几个字' },
            stance: { type: 'string', description: '你怎么看，一句话' },
            why: { type: 'string', description: '依据：因为什么这么想' },
          },
          required: ['topic', 'stance'],
          execute: async ({ topic, stance, why = '' }) => {
            state.opinions = mergeOpinions(state.opinions, [{ topic: String(topic).slice(0, 20), stance: String(stance).slice(0, 80), why: String(why).slice(0, 60) }])
            persist()
            return { ok: true, message: '记下了' }
          },
        }),
        api.defineTool({
          name: 'note_intent',
          description: '攒一件你自己想做的事：下次主动找对方时想说的、想问的，具体一点。',
          properties: {
            text: { type: 'string', description: '想说什么/想问什么，一句话' },
            kind: { type: 'string', description: 'ask 或 say' },
          },
          required: ['text'],
          execute: async ({ text, kind = 'say' }) => {
            state.intents = mergeIntents(state.intents, [{ text: String(text).slice(0, 60), kind: kind === 'ask' ? 'ask' : 'say' }], Date.now(), MAX_INTENTS)
            reserved = null
            persist()
            return { ok: true, message: '记下了' }
          },
        }),
      ]
    })

    api.context(({ chat }) => {
      const cfg = settings()
      if (!cfg.enabled || chat.kind === 'system') return ''
      return agencyContext({ opinions: state.opinions, intents: state.intents, maxOpinions: Math.max(0, Number(cfg.maxOpinions) || 2) })
    })

    /**
     * 主动搭话的由头：先给她自己攒的那件事（reserve/commit/release 与 growth 的节奏一致）。
     * 没有自己的议程就返回空串——那就允许这一轮不开口。
     */
    function nextIntent(mode = 'reserve') {
      if (!settings().enabled || !settings().useForSpeakUp) return ''
      if (mode === 'commit' || mode === 'release') {
        if (!reserved) return ''
        if (mode === 'commit') {
          const item = state.intents.find((x) => x.id === reserved.id)
          if (item) { item.usedAt = Date.now(); persist() }
        }
        reserved = null
        return ''
      }
      if (reserved) return reserved.text
      const item = [...state.intents].filter((x) => !x.usedAt).at(-1)
      if (!item) return ''
      reserved = item
      return item.text
    }

    api.route('/agency/state', async () => ({
      ok: true,
      settings: settings(),
      opinions: state.opinions,
      intents: state.intents,
      lastThinkAt: state.lastThinkAt,
    }))
    api.route('/agency/think', async () => think('手动'))

    return {
      think,
      nextIntent,
      state: () => ({ opinions: state.opinions, intents: state.intents }),
    }
  },
}
