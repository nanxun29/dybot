// AstrBot parser 的 Aurabot 原生接入层：复用已启用的 B 站 / 抖音原生解析能力。
const patterns = [
  { id: 'bilibili', re: /(?:https?:\/\/[^\s<>]*?(?:bilibili\.com|b23\.tv)[^\s<>]*|\bBV[0-9A-Za-z]{10}\b|\bav\d{1,12}\b)/i, get: (api) => api.lazy('bili') },
  { id: 'douyin', re: /https?:\/\/(?:www\.|v\.)?douyin\.com\/[^\s<>]+/i, get: (api) => api.lazy('douyin') },
]
const cleanUrl = (value) => String(value || '').replace(/[),，。！？!]+$/u, '')
function mentionsOtherBot(msg) {
  const raw = msg?.raw
  const selfId = String(raw?.self_id ?? '')
  if (!/^\d+$/.test(selfId) || !Array.isArray(raw?.message)) return false
  const mentions = raw.message.filter((segment) => segment?.type === 'at')
  if (!mentions.length || mentions.some((segment) => !/^\d+$/.test(String(segment.data?.qq ?? '')))) return false
  return mentions.some((segment) => String(segment.data.qq) !== selfId)
}

export default {
  id: 'parser',
  name: '链接解析',
  version: '0.1.0',
  api: 1,
  description: 'Aurabot 原生链接摘要适配：仅支持 B 站、抖音的现有 watch provider；不下载或发送媒体附件。',
  defaults: { enabled: true, bilibili: true, douyin: true },
  settings: [
    { key: 'enabled', label: '启用链接解析', type: 'switch' },
    { key: 'bilibili', label: '解析 B 站链接', type: 'switch' },
    { key: 'douyin', label: '解析抖音链接', type: 'switch' },
  ],
  setup(api) {
    const recent = new Map()
    api.on('message', async (msg) => {
      const cfg = api.settings()
      if (!cfg.enabled || !msg?.chatId || !msg.text || mentionsOtherBot(msg)) return false
      const text = String(msg.text).slice(0, 12_000)
      for (const provider of patterns) {
        if (!cfg[provider.id]) continue
        const match = text.match(provider.re)
        if (!match) continue
        const url = cleanUrl(match[0])
        const key = `${msg.chatId}\n${url}`
        const prior = recent.get(key)
        if (prior && Date.now() - prior.at < 90_000) {
          if (prior.text === text) return true
          recent.set(key, { at: Date.now(), text })
          return false
        }
        recent.set(key, { at: Date.now(), text })
        while (recent.size > 500) recent.delete(recent.keys().next().value)
        try {
          const parser = provider.get(api)
          if (typeof parser?.watch !== 'function') { recent.delete(key); return false }
          const result = await parser.watch(url)
          if (!result?.ok || !result.message) { recent.delete(key); return false }
          await api.reply(msg, String(result.message).slice(0, 6000))
          // 摘要是旁路 side effect：hook 首 true 会短路整轮；正常模型会话继续。
          return false
        } catch (error) {
          recent.delete(key)
          api.log.warn(`链接解析失败（${provider.id}）：${String(error?.message || error).slice(0, 300)}`)
          return false
        }
      }
      return false
    })
    api.command({
      name: '解析状态',
      desc: '查看链接解析开关及支持平台',
      run: () => {
        const c = api.settings()
        return `链接摘要：${c.enabled ? '开启' : '关闭'}；B站 watch 摘要：${c.bilibili ? '开启' : '关闭'}；抖音 watch 摘要：${c.douyin ? '开启' : '关闭'}。当前无其他平台 provider，也不提供媒体下载/附件发送。`
      },
    })
    return { supported: () => patterns.map((x) => x.id).filter((id) => api.settings()[id]) }
  },
}
