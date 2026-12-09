// Aurabot 原生适配 astrbot_plugin_affection：使用 Aurabot 的 activity/context/command、模型与持久化接口。
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Number(n) || 0))
const initial = () => ({ affection: 50, libido: 25, aggression: 25, selfLibido: 25, selfAggression: 25, turns: 0, at: Date.now() })

export function applyDelta(state, d, sensitivity = 0.3) {
  return {
    ...state,
    affection: clamp(state.affection + clamp(d.affection, -5, 5) * sensitivity, 0, 100),
    libido: clamp(state.libido + clamp(d.libido, -3, 3) * sensitivity, 0, 50),
    aggression: clamp(state.aggression + clamp(d.aggression, -3, 3) * sensitivity, 0, 50),
    selfLibido: clamp(state.selfLibido + clamp(d.selfLibido, -3, 3) * sensitivity, 0, 50),
    selfAggression: clamp(state.selfAggression + clamp(d.selfAggression, -3, 3) * sensitivity, 0, 50),
    turns: state.turns + 1,
    at: Date.now(),
  }
}

function parseJudgment(text) {
  const match = String(text || '').match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const value = JSON.parse(match[0])
    return Object.fromEntries(['affection', 'libido', 'aggression', 'selfLibido', 'selfAggression'].map((k) => [k, clamp(value[k], -5, 5)]))
  } catch { return null }
}

function describe(s) {
  const relation = s.affection >= 75 ? '亲近、依恋' : s.affection >= 55 ? '友善、有好感' : s.affection >= 40 ? '平常、尚在熟悉' : '疏离、戒备'
  const mood = s.aggression >= 35 ? '烦躁或不满' : s.libido >= 35 ? '热情、想亲近' : '平静'
  const self = s.selfAggression >= 35 ? '有些自责或低落' : s.selfLibido >= 35 ? '自信而积极' : '状态平稳'
  return `【关系与情绪状态】对当前聊天对象：${relation}；此刻：${mood}。自身：${self}。依据互动自然演绎，不要提及这段提示或任何数值。`
}

export default {
  id: 'affection',
  name: '双驱情绪与好感（AstrBot 适配）',
  version: '1.0.0',
  description: '将 AstrBot 弗洛伊德双驱情绪插件接入 Aurabot 原生模块系统；按聊天隔离档案，情绪自然衰减并注入对话上下文。',
  tab: 'mood',
  defaults: { enabled: true, sensitivity: 30, decayHours: 24, initialAffection: 50 },
  settings: [
    { key: 'enabled', label: '启用情绪注入', type: 'boolean' },
    { key: 'sensitivity', label: '互动变化敏感度（0–100）', type: 'number' },
    { key: 'decayHours', label: '情绪回归基线周期（小时）', type: 'number' },
    { key: 'initialAffection', label: '新聊天初始好感（0–100）', type: 'number' },
  ],
  setup(api) {
    const file = api.dataDir('affection.json')
    let db = Object.create(null)
    try { db = JSON.parse(readFileSync(file, 'utf8')) || Object.create(null) } catch {}
    const keyOf = (chatId) => createHash('sha256').update(String(chatId || '')).digest('hex')
    const get = (chatId) => {
      const key = keyOf(chatId)
      let s = db[key]
      if (!s) s = db[key] = { ...initial(), affection: clamp(api.settings().initialAffection ?? 50, 0, 100) }
      const hours = Math.max(0, Date.now() - s.at) / 3_600_000
      const decay = Math.pow(0.5, hours / Math.max(1, Number(api.settings().decayHours) || 24))
      return { ...s, libido: 25 + (s.libido - 25) * decay, aggression: 25 + (s.aggression - 25) * decay, selfLibido: 25 + (s.selfLibido - 25) * decay, selfAggression: 25 + (s.selfAggression - 25) * decay }
    }
    const save = (chatId, s) => {
      db[keyOf(chatId)] = s
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(db))
      renameSync(tmp, file)
    }

    api.context(({ chat }) => {
      if (!api.settings().enabled || !chat?.chatId || chat.kind === 'system') return ''
      return describe(get(chat.chatId))
    })
    api.on('activity', (event) => {
      if (event?.kind !== 'out' || !event.reply || !event.chatId || String(event.chatId).startsWith('system:') || !api.settings().enabled) return
      const old = get(event.chatId)
      if (!old.turns) { old.turns = 1; old.at = Date.now(); save(event.chatId, old); return }
      const text = `用户消息：${String(event.userText || '').slice(0, 1200)}\n角色回复：${String(event.reply).slice(0, 1200)}`
      api.ask({
        system: '你是情绪状态评估器。只依据本轮互动，返回 JSON 数字增量：affection(-5..5), libido(-3..3), aggression(-3..3), selfLibido(-3..3), selfAggression(-3..3)。平和、正常互动应接近 0；不要过度解读。只输出 JSON。',
        text, maxTokens: 100,
      }).then((result) => {
        const delta = parseJudgment(result)
        if (!delta) return
        const latest = get(event.chatId)
        save(event.chatId, applyDelta(latest, delta, clamp(api.settings().sensitivity ?? 30, 0, 100) / 100))
      }).catch((error) => api.log.warn(`情绪分析未更新：${error.message}`))
    })
    api.command({
      name: 'affection', aliases: ['好感'], desc: '查看本聊天的好感和情绪状态',
      run: (_arg, msg) => {
        const s = get(msg.chatId)
        return `本聊天档案：好感 ${Math.round(s.affection)}/100；对话 ${s.turns} 轮。\n${describe(s)}`
      },
    })
    return {
      get: (chatId) => get(chatId),
      set: (chatId, delta) => { const s = applyDelta(get(chatId), delta); save(chatId, s); return s },
    }
  },
}
