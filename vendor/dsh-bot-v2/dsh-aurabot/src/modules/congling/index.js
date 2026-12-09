// “从绫开始”原生 Aurabot 适配：把原插件的拟人化表达接入真实回复链路。
// 长期记忆、日记、主动消息、QQ 扩展等复用 Aurabot 自身模块，避免双份状态。

import { setupPrivateDiary, PRIVATE_DIARY_DEFAULTS, PRIVATE_DIARY_SETTINGS } from './diary.js'
import { setupConglingNight, CONGLING_NIGHT_DEFAULTS, CONGLING_NIGHT_SETTINGS } from './night.js'

const SENTENCE_END = /(?<=[。！？!?…~～])\s*/u
const CLAUSE_END = /(?<=[，,、])\s*/u

export function cleanReply(text, settings = {}) {
  let result = String(text ?? '')
  if (settings.removeEmoji) result = result.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
  if (settings.collapseLines) result = result.replace(/[\t ]*\n[\t ]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (settings.removeFinalPeriod) result = result.replace(/([。．.])(?=\s*(?:\n|$))/g, '')
  return result
}

function splitReply(text, limit) {
  const source = String(text || '').trim()
  if (source.length <= 14) return source ? [source] : []
  let parts = source.split(SENTENCE_END).map((part) => part.trim()).filter(Boolean)
  const merged = []
  for (const part of parts) {
    if (merged.length && part.length < 6) merged[merged.length - 1] += part
    else merged.push(part)
  }
  parts = merged.flatMap((part) => {
    if (part.length <= 40) return [part]
    const clauses = part.split(CLAUSE_END).filter(Boolean)
    if (clauses.length < 2) return [part]
    const out = []
    let line = ''
    for (const clause of clauses) {
      if (line && line.length + clause.length > 40) { out.push(line.trim()); line = clause }
      else line += clause
    }
    if (line.trim()) out.push(line.trim())
    return out
  })
  if (parts.length > limit) parts = [...parts.slice(0, limit - 1), parts.slice(limit - 1).join(' ')]
  return parts
}

export default {
  id: 'congling',
  name: '从绫开始',
  version: '1.1.0',
  api: 1,
  description: '将从绫的自然口语、回复分句与输出清理真正接入 Aurabot；记忆、日记、主动消息等复用原生模块。',
  defaults: { enabled: true, removeEmoji: false, removeFinalPeriod: true, collapseLines: true, splitReplies: true, ...PRIVATE_DIARY_DEFAULTS, ...CONGLING_NIGHT_DEFAULTS },
  settings: [
    { key: 'enabled', label: '启用从绫表达适配', type: 'switch' },
    { key: 'splitReplies', label: '较长回复按标点自然分条', type: 'switch', hint: '短回复保持一条；沿用 Aurabot 自己的逐条发送节奏。' },
    { key: 'removeEmoji', label: '移除 emoji', type: 'switch' },
    { key: 'removeFinalPeriod', label: '移除句末句号', type: 'switch' },
    { key: 'collapseLines', label: '压平多余换行', type: 'switch' },
    ...PRIVATE_DIARY_SETTINGS,
    ...CONGLING_NIGHT_SETTINGS,
  ],
  tab: 'mood',
  setup(api) {
    const night = setupConglingNight(api)
    const privateDiary = setupPrivateDiary(api)
    const config = () => api.settings()
    api.rule(() => {
      if (!config().enabled) return ''
      return '采用自然口语和短句，像熟人聊天；避免无必要的长篇解释、模板式开场和重复总结。不要为了显得拟人而故意错字或过度拆句。'
    })
    api.on('reply', (text) => {
      const cfg = config()
      if (!cfg.enabled) return
      const cleaned = cleanReply(text, cfg)
      return cleaned === text ? undefined : cleaned
    })
    api.on('reply/items', (items, info = {}) => {
      const cfg = config()
      if (!cfg.enabled || !cfg.splitReplies || !Array.isArray(items)) return
      const chatId = String(info.chatId || '')
      const limit = chatId.startsWith('group:') ? 2 : 3
      if (items.length !== 1 || items[0]?.kind !== 'text' || typeof items[0].value !== 'string') return
      const chunks = splitReply(items[0].value, limit)
      return chunks.length > 1 ? chunks.map((value) => ({ ...items[0], value })) : undefined
    })
    api.command({
      name: 'congling', aliases: ['从绫'], desc: '查看从绫适配状态及 Aurabot 原生能力映射',
      run: () => {
        const names = [['memory', '长期记忆'], ['mood', '心情'], ['needs', '睡眠与生理需求'], ['diary', 'QQ 空间日记'], ['proactive-chat', '主动消息'], ['virtual-life', '虚拟人生'], ['qq-tools', 'QQ 扩展'], ['parser', '链接解析']]
        const active = names.filter(([id]) => api.has(id)).map(([, name]) => name)
        return `从绫 Aurabot 适配：${config().enabled ? '已启用' : '已关闭'}；自然口语与回复分条由本模块处理。\nAurabot 原生能力：${active.join('、') || '未检测到相关模块'}。`
      },
    })
    return { cleanReply, splitReply, privateDiary, night }
  },
}
