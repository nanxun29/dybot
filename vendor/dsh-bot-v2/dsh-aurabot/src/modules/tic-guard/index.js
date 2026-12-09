// 内置模块：口癖刹车。专治「每句都反问 + 每条都挂表情」这种一眼看出是程序的形状。
//
// 只看她自己最近说过的几句（同一个聊天里）：
//   - 连着两句反问 → 这一轮提醒她别再问；
//   - 连着两条挂表情 → 这一轮把表情扣掉；
//   - 上一条太长 → 提醒她短一点。
// 不改人设、不改内容，只管「形状」。

import { shouldDropSticker, ticHint } from '../../features/tics.js'

const MAX_CHATS = 120
const KEEP = 6

export default {
  id: 'tic-guard',
  name: '口癖刹车',
  version: '1.0.0',
  api: 1,
  description: '防止她每句都反问、每条都挂表情：连着出现就先停一下',
  tab: 'speakup',
  files: ['features/tics.js'],
  defaults: {
    enabled: true,
    askStreak: 2,
    stickerGap: 2,
    longHint: true,
  },
  settings: [
    { key: 'enabled', label: '开关', type: 'switch', hint: '关掉后她可能又会连着反问、连着挂表情' },
    { key: 'askStreak', label: '连着几句反问就提醒', type: 'number', hint: '默认 2；设 0 = 不管' },
    { key: 'stickerGap', label: '连着几条挂过表情就先不挂', type: 'number', hint: '默认 2；设 0 = 不管' },
    { key: 'longHint', label: '上一条太长时提醒她短点', type: 'switch' },
  ],
  setup(api) {
    const settings = () => api.settings()
    /** chatId → 最近几条 [{ text, sticker, at }] */
    const recent = new Map()

    const push = (chatId, item) => {
      const list = recent.get(chatId) || []
      list.push({ at: Date.now(), ...item })
      recent.set(chatId, list.slice(-KEEP))
      if (recent.size > MAX_CHATS) recent.delete(recent.keys().next().value)
    }

    // 她自己发出去一条，就记一笔（text 里带没带表情标签都能看出用没用表情）
    api.on('activity', (a) => {
      if (a.kind !== 'out' || !a.chatId) return
      const text = String(a.reply || '')
      push(a.chatId, { text, sticker: /<sticker|\[sticker\]/.test(text) })
    })

    api.context(({ chat }) => {
      const cfg = settings()
      if (!cfg.enabled || chat.kind === 'system') return ''
      const list = recent.get(chat.chatId) || []
      const n = Math.max(0, Number(cfg.askStreak) || 0)
      const last = list.at(-1)
      if (n && list.length >= n) {
        const hit = ticHint({ recent: n === 2 ? list : list.slice(-n) })
        if (hit) return hit
      }
      if (cfg.longHint && last && String(last.text).replace(/<[^>]+>/g, '').length > 45) return ticHint({ lastLen: 60 })
      return ''
    })

    // 发送前把这一轮的表情扣掉（只扣表情，不动文字）
    api.on('reply/items', (items, { chatId } = {}) => {
      const cfg = settings()
      if (!cfg.enabled || !chatId) return items
      const gap = Math.max(0, Number(cfg.stickerGap) || 0)
      if (!gap) return items
      if (!shouldDropSticker(recent.get(chatId) || [], gap)) return items
      const kept = items.filter((it) => it.kind !== 'sticker')
      return kept.length ? kept : items
    })

    api.route('/tic-guard/state', async () => ({
      ok: true,
      settings: settings(),
      recent: [...recent].slice(-10).map(([chatId, list]) => ({ chatId, last: list.slice(-3).map((x) => ({ text: String(x.text).slice(0, 60), sticker: x.sticker })) })),
    }))

    return { state: () => ({ chats: recent.size }) }
  },
}
