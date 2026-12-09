// Aurabot 原生梗百科：本地 SQLite 词库、预查注入、模型查询工具与可编辑控制面板。
import { copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { findMeme, memeLine, memeText, searchMeme } from '../../features/memewiki.js'

const CURRENT_VERSION = '2.0.0'
const SOURCE_VERSION = '0.1.2'
const REPO = 'https://github.com/thawline/dsh-memewiki'
const UPSTREAM_PACKAGE = 'https://raw.githubusercontent.com/thawline/dsh-memewiki/main/package.json'
const clamp = (value, fallback, min, max) => Math.max(min, Math.min(max, Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback))
const compareVersion = (a, b) => {
  const aa = String(a || '').replace(/^v/i, '').split('.').map((x) => Number.parseInt(x, 10) || 0)
  const bb = String(b || '').replace(/^v/i, '').split('.').map((x) => Number.parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) if ((aa[i] || 0) !== (bb[i] || 0)) return (aa[i] || 0) - (bb[i] || 0)
  return 0
}
const text = (value, max) => String(value ?? '').trim().slice(0, max)

export default {
  id: 'memewiki',
  name: '梗百科',
  version: CURRENT_VERSION,
  api: 1,
  description: '本地离线梗词库、自动预查、查词工具与词条管理面板',
  panel: 'panel.js',
  keepPanel: true,
  files: ['features/memewiki.js', 'modules/memewiki/panel.js'],
  defaults: { enabled: true, autoLookup: true, degreeOverride: false, degree: 50 },
  setup(api) {
    const settings = () => ({ ...this.defaults, ...api.settings() })
    const file = api.dataDir('memes.db')
    const bundledFile = join(api.dir, 'memes.db')
    let database
    let rowsCache = null
    const lastHit = new Map()

    function db() {
      if (database) return database
      if (!existsSync(file) && existsSync(bundledFile)) copyFileSync(bundledFile, file)
      if (!existsSync(file)) return null
      database = new DatabaseSync(file)
      return database
    }
    function allRows() {
      if (!rowsCache) rowsCache = db()?.prepare('SELECT title, slug, tags, usage, origin, other, summary, aliases FROM memes').all() || []
      return rowsCache
    }
    function remember(chatId, meme) {
      lastHit.set(String(chatId), { title: meme.title, at: Date.now() })
      if (lastHit.size > 200) lastHit.delete(lastHit.keys().next().value)
    }
    function lookup(query) {
      const meme = searchMeme(query, allRows())
      return meme || findMeme(query, allRows())
    }
    const settingsState = () => {
      const cfg = settings()
      return { autoLookup: cfg.autoLookup !== false, degreeOverride: cfg.degreeOverride === true, degree: clamp(cfg.degree, 50, 0, 100) }
    }
    const scaleOptions = () => {
      const cfg = settingsState()
      return { degree: cfg.degree, degreeEnabled: cfg.degreeOverride }
    }

    api.context(({ chat, sessionId }) => {
      const cfg = settings()
      if (!cfg.enabled || cfg.autoLookup === false || chat.kind === 'system') return ''
      const input = api.core.hub.lastTextOf?.(sessionId) || ''
      if (!input || input.length > 500) return ''
      const meme = findMeme(input, allRows())
      if (!meme) return ''
      remember(chat.chatId, meme)
      return memeLine(meme, { ...scaleOptions(), maxChars: 1400 })
    })

    const makeTool = (name) => api.defineTool({
      name,
      description: '查网络梗、缩写、黑话的含义和用法。没把握时查本地词库；查不到就照实说没收录，不要编造。',
      properties: { query: { type: 'string', description: '梗名、缩写或黑话' } },
      required: ['query'],
      execute: async ({ query }, { chat } = {}) => {
        if (!settings().enabled) return { ok: false, message: '梗百科当前已关闭' }
        const q = text(query, 80)
        if (!q) return { ok: false, message: '给我一个要查的梗名或词。' }
        const meme = lookup(q)
        if (!meme) return { ok: false, message: `本地词库没收录「${q}」。别硬解释，可以问对方这是什么梗。` }
        if (chat?.chatId) remember(chat.chatId, meme)
        return { ok: true, message: memeLine(meme, { ...scaleOptions(), maxChars: 1600 }) }
      },
    })
    api.tool(() => settings().enabled ? [makeTool('search_meme_wiki'), makeTool('lookup_meme')] : [])

    function state() {
      const conn = db()
      const count = conn?.prepare('SELECT COUNT(*) AS n FROM memes').get()?.n || 0
      let builtAt = ''
      try { builtAt = String(conn?.prepare("SELECT value FROM meta WHERE key = 'built_at'").get()?.value || '') } catch {}
      return { ok: true, total: count, builtAt, file, writable: Boolean(conn), version: CURRENT_VERSION, ...settingsState(), recent: [...lastHit].slice(-20).map(([chatId, item]) => ({ chatId, ...item })) }
    }

    api.route('/memewiki/state', async () => state())
    api.route('/memewiki/list', async (req) => {
      const conn = db()
      if (!conn) return { ok: true, total: 0, items: [] }
      const query = text(api.core.http.query(req).q, 100)
      const limit = clamp(api.core.http.query(req).limit, 40, 1, 120)
      const offset = clamp(api.core.http.query(req).offset, 0, 0, 10_000_000)
      const where = query ? "WHERE instr(lower(coalesce(title,'') || ' ' || coalesce(tags,'') || ' ' || coalesce(summary,'') || ' ' || coalesce(aliases,'')), lower(?)) > 0" : ''
      const args = query ? [query] : []
      const total = conn.prepare(`SELECT COUNT(*) AS n FROM memes ${where}`).get(...args).n
      const items = conn.prepare(`SELECT title, tags, usage, origin, summary, aliases FROM memes ${where} ORDER BY title LIMIT ? OFFSET ?`).all(...args, limit, offset)
      return { ok: true, total, items }
    })
    api.route('/memewiki/get', async (req) => {
      const title = text(api.core.http.query(req).title, 60)
      if (!title) return { ok: false, error: '缺少词条标题' }
      const item = db()?.prepare('SELECT * FROM memes WHERE title = ?').get(title)
      return item ? { ok: true, item } : { ok: false, error: '没有这个词条' }
    })
    api.route('/memewiki/save', async (req) => {
      const conn = db()
      if (!conn) return { ok: false, error: '词库未加载' }
      const body = await api.core.http.body(req).catch(() => ({}))
      const title = text(body.title, 60)
      if (!title) return { ok: false, error: '标题不能为空（最多 60 字）' }
      const previous = conn.prepare('SELECT aliases FROM memes WHERE title = ?').get(title)
      const aliases = body.aliases === undefined ? String(previous?.aliases || '') : text(body.aliases, 500)
      conn.prepare('INSERT OR REPLACE INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        title, text(body.slug || title, 80), text(body.tags, 300), text(body.usage, 4000), text(body.origin, 4000), text(body.other, 2000), text(body.summary, 1000), aliases,
      )
      rowsCache = null
      return { ok: true, title }
    })
    api.route('/memewiki/delete', async (req) => {
      const conn = db()
      const body = await api.core.http.body(req).catch(() => ({}))
      const title = text(body.title, 60)
      if (!conn || !title) return { ok: false, error: title ? '词库未加载' : '缺少词条标题' }
      const result = conn.prepare('DELETE FROM memes WHERE title = ?').run(title)
      rowsCache = null
      return { ok: true, deleted: Number(result.changes) > 0 }
    })
    api.route('/memewiki/check-update', async () => {
      try {
        const response = await fetch(UPSTREAM_PACKAGE, { headers: { 'user-agent': 'aurabot-memewiki' }, signal: AbortSignal.timeout(8000) })
        if (!response.ok) return { ok: false, current: CURRENT_VERSION, error: `GitHub 返回 HTTP ${response.status}` }
        const remote = await response.json()
        const latest = text(remote.version, 40)
        if (!latest) return { ok: false, current: CURRENT_VERSION, error: '远端版本信息缺少版本号' }
        return { ok: true, current: CURRENT_VERSION, sourceVersion: SOURCE_VERSION, latest, updateAvailable: compareVersion(latest, SOURCE_VERSION) > 0, repository: REPO }
      } catch (error) {
        return { ok: false, current: CURRENT_VERSION, error: `检查失败：${String(error?.message || error).slice(0, 200)}` }
      }
    })

    api.onDispose(() => { try { database?.close() } catch {} })
    return {
      count: () => state().total,
      find: (query) => lookup(query),
      explain: (query) => { const meme = lookup(query); return meme ? memeText(meme) : '' },
      state,
    }
  },
}
