// 内置模块：生理需求。饿、渴、累、困四条会随时间变化的状态。
//
// 边界（照社区里最有效的做法，也照 notes/阿鱼-成长轨迹.md 里「别用设定替代经历」）：
//   - 状态是全局的一个身体，不按聊天分开；
//   - 关掉机器人也算时间：启动时按时间差补算，最多 96 小时；
//   - 到阈值会自己吃饭/喝水/休息/睡觉，但不发消息（不是通知，是状态变化）；
//   - 睡着时被私聊、被 @、被叫名字，只迷糊应一句，不继续聊；主人在面板或 /需求 醒 才能叫醒；
//   - 平时不占上下文，只有聊到相关话题、或某项到极限时才说一句。

import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { defineTool } from '../../tools/tools.js'
import {
  actionNote,
  applyAction,
  autoAct,
  contextFor,
  defaultState,
  isSleeping,
  settle,
  sleepReply,
  statusLines,
  ACTIONS,
} from '../../features/needs.js'

export default {
  id: 'needs',
  name: '生理需求',
  version: '1.0.0',
  api: 1,
  description: '饿、渴、累、困会随时间变化；到极限自己吃饭睡觉，睡着时只迷糊应一句，不会被消息叫醒',
  tab: 'mood',
  files: ['features/needs.js'],
  defaults: {
    enabled: true,
    hungerRate: 4,
    thirstRate: 5,
    fatigueRate: 2.5,
    sleepinessRate: 3,
    sleepFrom: 1,
    sleepTo: 9,
    sleepHours: 7,
    noticeAt: 65,
    urgentAt: 85,
    autoEnabled: true,
    autoEatAt: 85,
    autoDrinkAt: 85,
    autoRestAt: 80,
    autoSleepAt: 88,
    sleepReply: true,
    sleepReplyCooldownMin: 30,
    sleepReplyText: '',
    contextOnMention: true,
  },
  settings: [
    { key: 'enabled', label: '让她会饿会困', type: 'switch', hint: '关掉后状态不再变化，也不会因为睡觉不回消息' },
    { key: 'hungerRate', label: '饿：每小时涨多少', type: 'number', hint: '0=不缺，100=到极限；默认 4' },
    { key: 'thirstRate', label: '渴：每小时涨多少', type: 'number' },
    { key: 'fatigueRate', label: '累：每小时涨多少', type: 'number' },
    { key: 'sleepinessRate', label: '困：每小时涨多少', type: 'number', hint: '夜里（22 点后、6 点前）会乘 1.6' },
    { key: 'sleepFrom', label: '睡觉时段从几点开始', type: 'number', hint: '0~23；跨零点就填比 sleepTo 大的数' },
    { key: 'sleepTo', label: '睡觉时段到几点结束', type: 'number', hint: '0~23' },
    { key: 'sleepHours', label: '白天困了睡多久（小时）', type: 'number' },
    { key: 'noticeAt', label: '多少算「有点饿/渴/累/困」', type: 'number' },
    { key: 'urgentAt', label: '多少算「到极限」', type: 'number', hint: '到这个程度，不聊相关话题也会提醒她' },
    { key: 'autoEnabled', label: '自己吃饭睡觉', type: 'switch', hint: '开着：到阈值自己去吃/喝/休息/睡，不提醒' },
    { key: 'autoEatAt', label: '多饿会自己去吃', type: 'number' },
    { key: 'autoDrinkAt', label: '多渴会自己去喝', type: 'number' },
    { key: 'autoRestAt', label: '多累会自己休息', type: 'number' },
    { key: 'autoSleepAt', label: '多困会自己去睡', type: 'number' },
    { key: 'sleepReply', label: '睡着时被叫到应一句', type: 'switch' },
    { key: 'sleepReplyCooldownMin', label: '这句多久最多说一次（分钟）', type: 'number' },
    { key: 'sleepReplyText', label: '固定用哪句话（留空就随机）', type: 'text' },
    { key: 'contextOnMention', label: '聊到相关话题时才说她饿了/困了', type: 'switch', hint: '关掉就只在到极限时说她状态' },
  ],
  setup(api) {
    const file = api.dataDir('needs.json')
    const memory = api.lazy('memory')
    const settings = () => api.settings()
    let state = defaultState()
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      if (saved && typeof saved === 'object') state = { ...defaultState(), ...saved }
    } catch {}
    // 启动就把离线这段时间补上（关着的时候也会饿）
    state = settle(state, Date.now(), settings())

    function persist() {
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(state))
      renameSync(tmp, file)
    }
    const save = () => {
      try {
        persist()
      } catch (error) {
        api.log.warn('生理需求存档失败：', error.message)
      }
    }
    const sleeping = () => settings().enabled && isSleeping(state)
    const refresh = () => {
      state = settle(state, Date.now(), settings())
      return state
    }

    // 定时结算：到阈值自己处理，并把这件事记成经历（不是通知）
    api.every(60_000, () => {
      if (!settings().enabled) return
      refresh()
      const { state: next, acted } = autoAct(state, Date.now(), settings())
      state = next
      for (const action of acted) {
        const note = actionNote(action)
        if (note) memory?.addEvent?.({ text: note, tags: ['日常'], importance: 0.35 })
        api.log.info(`自己去${ACTIONS[action]?.label || action}了`)
      }
      save()
    }, '生理需求')

    // 睡着时被叫到：只应一句，不继续聊（主人可以用 /需求 醒 叫醒）
    let lastSleepReplyAt = 0
    api.on('message', (msg) => {
      if (!settings().enabled) return false
      refresh()
      if (!sleeping()) return false
      const text = String(msg?.text || '')
      const called = msg.kind === 'private' || msg.mentioned || /大肥鱼|肥鱼/.test(text)
      if (!called) return false
      const cooling = Date.now() - lastSleepReplyAt < Math.max(1, Number(settings().sleepReplyCooldownMin) || 30) * 60_000
      if (settings().sleepReply && !cooling) {
        lastSleepReplyAt = Date.now()
        Promise.resolve(api.sendText(msg.chatId, sleepReply({ sleepReplyText: settings().sleepReplyText }))).catch(() => {})
      }
      return true // 这一轮她不管了
    })

    api.on('poke', () => (sleeping() ? true : false))

    // 上下文：只有相关话题 / 到极限 / 正在睡觉时才有内容
    api.context(({ chat, sessionId }) => {
      if (!settings().enabled || chat.kind === 'system') return ''
      refresh()
      const text = api.core.hub.lastTextOf?.(sessionId) || ''
      return contextFor(state, text, settings())
    })

    api.rule(() => [
      '你也会饿、会渴、会累、会困：到极限会自己去吃饭喝水休息睡觉，不会硬撑着陪聊。',
      '睡着时被叫到只迷糊应一句，不会接着聊；主人叫醒你才会真的醒。',
    ])

    // 她自己知道状态，也能主动去做点什么
    api.tool(({ chat }) => {
      if (!settings().enabled || chat.kind === 'system') return []
      return defineTool({
        name: 'body_state',
        description: '看自己现在的身体状态（饿、渴、累、困），需要决定要不要去吃饭/休息/睡觉时用。',
        properties: {},
        required: [],
        execute: async () => {
          refresh()
          return { ok: true, message: statusLines(state).join('\n') }
        },
      })
    })

    api.command({
      name: '需求',
      aliases: ['needs'],
      desc: '看她的身体状态；/需求 吃|喝|咖啡|休息|看书|出门|睡|醒',
      run: (arg) => {
        const action = String(arg || '').trim()
        refresh()
        if (!action) return statusLines(state).join('\n')
        if (action === '醒') {
          state = applyAction(state, 'wake', Date.now(), settings())
          save()
          return '叫醒了。'
        }
        if (action === '睡') {
          state = { ...state, asleep: true, sleepUntil: Date.now() + Math.max(1, Number(settings().sleepHours) || 7) * 3_600_000, sleepiness: 100 }
          save()
          return '去睡了。'
        }
        const key = Object.keys(ACTIONS).find((k) => ACTIONS[k].label === action || k === action)
        if (!key) return `不认识「${action}」。可以：${Object.values(ACTIONS).map((a) => a.label).join('、')}、醒`
        const next = applyAction(state, key, Date.now(), settings())
        if (next.error) return next.error
        state = next
        save()
        return `${ACTIONS[key].label}了。${statusLines(state)[0]}`
      },
    })

    api.route('/needs/state', async () => {
      refresh()
      return { ok: true, state, sleeping: sleeping(), settings: settings(), status: statusLines(state) }
    })
    api.route('/needs/do', async (req) => {
      const action = String(api.core.http.query(req).action || '')
      refresh()
      if (action === 'wake') {
        state = applyAction(state, 'wake', Date.now(), settings())
        save()
        return { ok: true, message: '叫醒了', state }
      }
      const next = applyAction(state, action, Date.now(), settings())
      if (next.error) return { ok: false, message: next.error }
      state = next
      save()
      return { ok: true, state }
    })

    return {
      sleeping: () => sleeping(),
      state: () => state,
      refresh,
      act: (action) => {
        refresh()
        const next = applyAction(state, action, Date.now(), settings())
        if (next.error) return { ok: false, message: next.error }
        state = next
        save()
        return { ok: true, state }
      },
      wake: () => {
        state = applyAction(state, 'wake', Date.now(), settings())
        save()
        return state
      },
    }
  },
}
