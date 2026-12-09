// LivingMemory-to-Aurabot adapter: preserve the upstream agent-tool contract while
// storing and recalling through Aurabot's existing scoped memory store.
import { memoryLine } from '../../features/memory.js'
import { defineTool, str, int } from '../../tools/tools.js'

const list = (value) => (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
  .map((item) => String(item).trim().slice(0, 48))
  .filter(Boolean)
  .filter((item, index, all) => all.indexOf(item) === index)
  .slice(0, 5)

export default {
  id: 'livingmemory',
  name: 'LivingMemory 兼容层',
  version: '1.0.0',
  description: '将 LivingMemory 的主动记忆读写工具接入 Aurabot 原生记忆库',
  setup(api) {
    api.tool(({ chat }) => {
      const memory = api.use('memory')
      if (!memory || !api.config().memory.enabled || chat.kind === 'system') return []
      return [
        defineTool({
          name: 'memorize_long_term_memory',
          description: '将明确要求记住的内容、稳定偏好、身份信息、约定或项目背景保存为简洁事实。不要复制整段对话；仅保存当前会话可见范围内的信息。可附主题与关键事实标签。',
          properties: {
            memory: str('要保存的一句话长期记忆，最多 200 字'),
            topics: { type: 'array', items: { type: 'string' }, description: '可选主题标签，最多 5 个' },
            key_facts: { type: 'array', items: { type: 'string' }, description: '可选关键事实标签，最多 5 个' },
            sentiment: { type: 'string', enum: ['positive', 'neutral', 'negative'], description: '记忆情感倾向' },
            importance: { type: 'number', description: '重要程度，0 到 1，默认 0.7' },
            reason: str('可选的简短记录原因；不会单独写入记忆'),
          },
          required: ['memory'],
          execute: async ({ memory: text, topics, key_facts, sentiment, importance }) => {
            const clean = String(text || '').trim().slice(0, 200)
            if (!clean) return { ok: false, message: '记忆内容为空' }
            const keyFacts = list(key_facts), topicList = list(topics)
            const tags = [...new Set([...topicList, ...keyFacts, ...(['positive', 'neutral', 'negative'].includes(sentiment) ? [`sentiment:${sentiment}`] : [])])].slice(0, 5)
            const result = memory.add({ text: clean, tags, keyFacts, topics: topicList, sentiment: ['positive', 'neutral', 'negative'].includes(sentiment) ? sentiment : undefined, importance: Number.isFinite(Number(importance)) ? Math.max(0, Math.min(1, Number(importance))) : 0.7, source: 'tool', chat })
            return { ...result, memorized: result.ok, id: result.id || result.updated || '' }
          },
        }),
        defineTool({
          name: 'recall_long_term_memory',
          description: '当当前上下文不足，或对方询问过去的事实、偏好、约定和经历时检索长期记忆。使用简短关键词；结果按 Aurabot 当前会话的记忆可见范围筛选。',
          properties: {
            query: str('简短检索词或主题'),
            k: int('本次最多返回几条，1 到 8，默认 5'),
            include_source: { type: 'boolean', description: '兼容 LivingMemory 参数；Aurabot 不保存原始来源消息，因此此选项不改变结果' },
          },
          required: ['query'],
          execute: async ({ query, k, include_source }) => {
            const q = String(query || '').trim().slice(0, 200)
            if (!q) return { ok: false, message: '检索词为空', query: q, count: 0, results: [] }
            const limit = Math.max(1, Math.min(8, Number.isFinite(Number(k)) ? Math.trunc(Number(k)) : 5))
            const hits = memory.recall(q, { about: chat.userId, chat, limit, effort: true })
            const results = hits.map(({ it, score }) => {
              const result = { id: it.id, memory: memoryLine(it), score }
              if (include_source) result.source = memory.readSources?.(it.id, chat) || { ok: false, status: 'unsupported', code: 'SOURCE_UNAVAILABLE' }
              return result
            })
            return { ok: true, query: q, count: results.length, results, message: results.length ? results.map((item) => item.memory).join('；') : '没有找到相关记忆' }
          },
        }),
        defineTool({
          name: 'read_long_term_memory',
          description: '按记忆编号深读可信来源原句。只回读已保存的来源引用；没有原始引用时明确返回 unsupported。',
          properties: { id: str('要深读的记忆编号'), deep: { type: 'boolean', description: '兼容参数；返回已持久化的全部来源引用' } },
          required: ['id'],
          execute: async ({ id }) => memory.readSources?.(String(id || '').slice(0, 80), chat) || { ok: false, status: 'unsupported', code: 'SOURCE_UNAVAILABLE' },
        }),
        defineTool({
          name: 'forget_long_term_memory',
          description: '仅主人可用。将本会话可见的记忆归档（可从记忆管理界面恢复）；只传本轮 recall 返回的 ID，不要猜 ID 或批量遗忘。',
          properties: {
            memory_ids: { type: 'array', items: { type: 'string' }, description: '要归档的记忆 ID，最多 3 个' },
            reason: str('可选归档原因，最多 200 字'),
          },
          required: ['memory_ids'],
          execute: async ({ memory_ids, reason }) => {
            if (chat.kind !== 'private' || !api.isOwner(chat.userId)) return { ok: false, forgotten: false, code: 'OWNER_ONLY' }
            if (!Array.isArray(memory_ids) || memory_ids.length < 1 || memory_ids.length > 3) return { ok: false, forgotten: false, code: 'INVALID_MEMORY_IDS' }
            const ids = [...new Set(memory_ids.map((id) => String(id || '').trim().slice(0, 80)).filter(Boolean))]
            if (!ids.length) return { ok: false, forgotten: false, code: 'INVALID_MEMORY_IDS' }
            const results = ids.map((id) => memory.forget?.(id, chat, reason) || { ok: false, code: 'NOT_VISIBLE' })
            return { ok: results.every((item) => item.ok), forgotten: results.every((item) => item.ok), results }
          },
        }),
      ]
    })
    return { source: 'astrbot_plugin_livingmemory', tools: ['memorize_long_term_memory', 'recall_long_term_memory'] }
  },
}
