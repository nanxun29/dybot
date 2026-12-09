// Aurabot 原生移植：参考 astrbot_plugin_proactive_chat 的静默调度与会话白名单；复用 Aurabot hub，不引入 AstrBot/APScheduler/Web 服务。
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'

export function parseChatIds(value) {
  return new Set(String(value || '').split(/[\s,，;；]+/).map((x) => x.trim()).filter((x) => /^(private|group):\d+$/.test(x)))
}
export function isQuietHour(hour, range) {
  const m = String(range || '').match(/^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/)
  if (!m) return false
  const from = Number(m[1]), to = Number(m[2])
  if (from > 23 || to > 23 || from === to) return false
  return from < to ? hour >= from && hour < to : hour >= from || hour < to
}
export function canNudge(record, now, cfg, { day = new Date(now).toDateString(), dailyBudget } = {}) {
  if (!record?.lastActive || !record.chat || now < (record.nextAt || record.lastActive + cfg.idleMinutes * 60_000)) return false
  const count = record.day === day ? Number(record.count) || 0 : 0
  const configured = Math.max(1, Number(cfg.maxPerDay) || 1)
  const cap = dailyBudget === undefined ? configured : Math.max(0, Math.min(configured, Number(dailyBudget) || 0))
  return count < cap && (Number(cfg.maxUnanswered) <= 0 || (Number(record.unanswered) || 0) < Number(cfg.maxUnanswered))
}
export function canUseProactiveWindow(record, window) {
  return Boolean(window?.id && window?.date && !(record?.windowDate === window.date && (record.sentWindowIds || []).includes(window.id)))
}
const safeName = (chat) => chat?.kind === 'group' ? `群聊 ${chat.groupId || chat.chatId}` : chat?.nickname || '对方'

export default {
  id: 'proactive-chat',
  name: '主动消息（AstrBot 适配）',
  version: '1.0.0',
  description: '按白名单和静默时长调度私聊 / 群聊主动消息；使用 Aurabot 已有会话、人格和发送链路。',
  tab: 'speakup',
  defaults: { enabled: false, sessionIds: '', idleMinutes: 240, intervalMinutes: 720, maxPerDay: 2, maxUnanswered: 2, quietHours: '23-8', useVirtualLifeWindows: false, prompt: '自然地延续最近的话题，或轻松问候对方。结合当前时间和聊天记录，只说一两句；不要提及系统任务。' },
  settings: [
    { key: 'enabled', label: '启用主动消息', type: 'switch', hint: '默认关闭；只会向下方明确列出的会话发送。' },
    { key: 'sessionIds', label: '允许的会话 ID', type: 'textarea', hint: '每行一个，如 private:123456 或 group:123456；只接受数字 QQ 会话 ID。' },
    { key: 'idleMinutes', label: '静默多久后可以触发（分钟）', type: 'number' },
    { key: 'intervalMinutes', label: '两次主动消息间隔（分钟）', type: 'number' },
    { key: 'maxPerDay', label: '每个会话每日上限', type: 'number' },
    { key: 'maxUnanswered', label: '未回复时连续主动上限（0 不限）', type: 'number' },
    { key: 'quietHours', label: '免打扰时段（小时，如 23-8）', type: 'text' },
    { key: 'useVirtualLifeWindows', label: '遵循虚拟人生主动窗口', type: 'switch', hint: '默认关闭；开启后仅在日程主动窗口内发送，窗口数同时作为每日额度上限' },
    { key: 'prompt', label: '主动消息提示词', type: 'textarea' },
  ],
  setup(api) {
    const hub = api.core.hub
    const file = api.dataDir('proactive-chat.json')
    const records = Object.create(null)
    try { Object.assign(records, JSON.parse(readFileSync(file, 'utf8')) || {}) } catch {}
    const busy = new Set()
    const delivered = new Set()
    const config = () => api.settings()
    const keyOf = (id) => createHash('sha256').update(String(id)).digest('hex')
    const persist = () => { const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify(records)); renameSync(tmp, file) }
    const allowed = () => parseChatIds(config().sessionIds)

    api.on('activity', (event) => {
      const id = String(event?.chatId || '')
      if (event?.kind === 'out' && busy.has(id)) { delivered.add(id); return }
      if (event?.kind !== 'in' || !event.chatId || !event.chat || !['private', 'group'].includes(event.chat.kind)) return
      if (!allowed().has(id)) return
      const key = keyOf(id), old = records[key] || {}
      records[key] = { ...old, chat: event.chat, lastActive: Number(event.timestamp) || Date.now(), nextAt: 0, unanswered: 0 }
      persist()
    })

    async function fire(id, window = null) {
      const cfg = config(), chat = records[keyOf(id)]?.chat
      if (!cfg.enabled || !allowed().has(id) || !chat || !hub.sessions()?.[id] || busy.has(id)) return false
      busy.add(id)
      delivered.delete(id)
      try {
        const record = records[keyOf(id)] || {}
        const now = new Date()
        const prompt = `【主动消息任务】现在是 ${now.toLocaleString('zh-CN')}。你正在和${safeName(chat)}聊天；此前主动发言后未收到回复 ${Number(record.unanswered) || 0} 次。${window ? `本次日程窗口：${window.intent}（${window.at}）。` : ''}${String(cfg.prompt || '').slice(0, 1200)}\n请结合这个 Aurabot 会话里已有的聊天上下文作答。`
        await hub.pushToSession(chat, [{ type: 'text', text: prompt }], '')
        const sent = delivered.has(id)
        const day = window?.date || new Date().toDateString()
        const sentWindowIds = window && sent ? (record.windowDate === day ? [...new Set([...(record.sentWindowIds || []), window.id])].slice(-8) : [window.id]) : record.sentWindowIds
        records[keyOf(id)] = { ...record, chat, day, count: record.day === day ? (Number(record.count) || 0) + (sent ? 1 : 0) : (sent ? 1 : 0), unanswered: (Number(record.unanswered) || 0) + (sent ? 1 : 0), nextAt: Date.now() + Math.max(1, Number(cfg.intervalMinutes) || 720) * 60_000, ...(window && sent ? { windowDate: day, sentWindowIds } : {}) }
        persist()
        return true
      } catch (error) {
        api.log.warn(`主动消息 ${id} 未触发：${error.message}`)
        return false
      } finally { busy.delete(id); delivered.delete(id) }
    }

    async function tick() {
      const cfg = config()
      if (!cfg.enabled || isQuietHour(new Date().getHours(), cfg.quietHours)) return
      const allow = allowed(), now = Date.now()
      const virtualLife = cfg.useVirtualLifeWindows ? api.use('virtual-life') : null
      for (const id of allow) {
        const record = records[keyOf(id)]
        const window = cfg.useVirtualLifeWindows ? virtualLife?.proactiveWindow?.(record?.chat?.kind, new Date(now)) : null
        if (cfg.useVirtualLifeWindows && (!window || !canUseProactiveWindow(record, window))) continue
        const budget = cfg.useVirtualLifeWindows ? window.budget : undefined
        if (canNudge(record, now, cfg, { day: window?.date || new Date(now).toDateString(), dailyBudget: budget })) await fire(id, window)
      }
    }
    api.every(60_000, tick, '主动消息调度')
    api.command({ name: '主动聊', aliases: ['proactive'], desc: '按当前会话白名单立即主动说一句', run: async (_arg, msg) => (await fire(String(msg.chatId))) ? '已发起这一轮主动对话。' : '当前会话未启用、未在白名单中，或暂时无法触发。' })
    api.route('/proactive/state', async () => ({ ok: true, enabled: !!config().enabled, allowed: [...allowed()], sessions: Object.fromEntries([...allowed()].map((id) => [id, records[keyOf(id)] ? { lastActive: records[keyOf(id)].lastActive, nextAt: records[keyOf(id)].nextAt, count: records[keyOf(id)].count || 0, unanswered: records[keyOf(id)].unanswered || 0 } : null])) }))
    api.route('/proactive/fire', async (req) => {
      const id = String(api.core.http.query(req).chatId || '')
      return { ok: await fire(id) }
    })
    return { tick, fire, state: () => records }
  },
}
