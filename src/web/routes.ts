import type { Db } from '../store/db.ts'
import type { DouyinConfig } from '../config/schema.ts'
import { validateConfig } from '../config/validate.ts'
import { createMemoryStore } from '../agent/memory.ts'
import { createDraft, getDraft, listDrafts, updateDraft } from '../store/repos.ts'
import { createPersonaStore, buildPersonaPrompt } from '../agent/persona.ts'
import { renderConsole } from './panel.ts'

/**
 * Web 管理接口（P5 起逐步补齐页面）。
 * 这里只做纯函数式 handler：不绑 HTTP 框架，DSH 侧用 ctx.webServer.register 挂，
 * 测试直接调 handler，不需要起服务器。
 */
export interface WebRequest {
  query?: Record<string, string | undefined>
  body?: unknown
}

export interface WebResponse {
  status: number
  body: unknown
  /** 非 JSON 响应（如控制台 HTML）时指定 */
  contentType?: string
}

export interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  path: string
  handler: (req: WebRequest) => WebResponse
}

export interface WebDeps {
  db: Db
  getConfig: () => DouyinConfig
  setConfig?: (next: DouyinConfig) => { ok: boolean; errors: Array<{ path: string; message: string }> }
  capabilities?: Array<{ id: string; support: string; reason?: string }>
  /** 动态能力清单（优先于静态数组） */
  capabilitiesProvider?: () => Array<{ id: string; support: string; reason?: string }>
  now?: () => number
}

const ok = (body: unknown): WebResponse => ({ status: 200, body })
const bad = (message: string): WebResponse => ({ status: 400, body: { error: message } })

export function createRoutes(deps: WebDeps): Route[] {
  const now = deps.now ?? (() => Date.now())
  const memory = createMemoryStore(deps.db)
  const persona = createPersonaStore(deps.db)

  return [
    {
      method: 'GET',
      path: '/api/douyin/dashboard',
      handler: () => {
        const cfg = deps.getConfig()
        const count = (sql: string, ...args: unknown[]) =>
          Number((deps.db.prepare(sql).get(...(args as never[])) as { c: number }).c)
        const since = now() - 86_400_000
        return ok({
          mode: cfg.runtime.mode,
          emergencyStop: cfg.runtime.emergencyStop,
          accounts: {
            owner: { uid: cfg.accounts.owner.uid, readOnly: true },
            avatar: { uid: cfg.accounts.avatar.uid },
          },
          events24h: count('SELECT COUNT(*) AS c FROM events WHERE at >= ?', since),
          ignored24h: count("SELECT COUNT(*) AS c FROM events WHERE status = 'ignored' AND at >= ?", since),
          tasksQueued: count("SELECT COUNT(*) AS c FROM tasks WHERE status IN ('queued','awaiting_agent','draft','approval')"),
          sends24h: count('SELECT COUNT(*) AS c FROM sends WHERE at >= ?', since),
          failedSends24h: count("SELECT COUNT(*) AS c FROM sends WHERE status IN ('failed','uncertain') AND at >= ?", since),
          memoryItems: count('SELECT COUNT(*) AS c FROM memory_items'),
          personaVersion: persona.active()?.version ?? 0,
        })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/inbox',
      handler: (req) => {
        const limit = Math.min(Number(req.query?.limit ?? 20) || 20, 100)
        const events = deps.db
          .prepare('SELECT id, type, at, received_by, send_as, actor_id, work_id, comment_id, confidence, status FROM events ORDER BY at DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>
        const items = events.map((e) => {
          const audit = deps.db
            .prepare('SELECT stage, decision, reason FROM audit WHERE event_id = ? ORDER BY id ASC LIMIT 6')
            .all(String(e.id)) as Array<Record<string, unknown>>
          return { ...e, audit }
        })
        return ok({ items })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/config',
      handler: () => ok(deps.getConfig()),
    },
    {
      method: 'PUT',
      path: '/api/douyin/config',
      handler: (req) => {
        if (!deps.setConfig) return { status: 501, body: { error: '配置写入未接线' } }
        const incoming = req.body as DouyinConfig
        const check = validateConfig(incoming)
        if (!check.ok) return { status: 400, body: { errors: check.errors } }
        const res = deps.setConfig(check.config)
        return res.ok ? ok({ saved: true, warnings: check.warnings }) : { status: 400, body: { errors: res.errors } }
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/persona',
      handler: () => {
        const active = persona.active()
        return ok({
          active: active ?? null,
          prompt: active ? buildPersonaPrompt(active) : null,
          versions: persona.versions(),
        })
      },
    },
    {
      method: 'POST',
      path: '/api/douyin/persona',
      handler: (req) => {
        const body = req.body as { name?: string; identity?: string; traits?: string[]; style?: string } | undefined
        if (!body?.name || !body.identity) return bad('name 与 identity 必填')
        const saved = persona.save(
          {
            name: body.name,
            identity: body.identity,
            traits: body.traits ?? [],
            style: body.style ?? '',
          },
          'main',
          now(),
        )
        return ok({ saved: true, version: saved.version })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/memory',
      handler: (req) => {
        const scope = req.query?.scope
        const q = req.query?.q
        if (q) {
          const scopes = scope ? [scope] : ['*']
          return ok({ items: memory.recall({ query: q, scopes, limit: 20, now: now() }) })
        }
        if (!scope) return bad('需要 scope 或 q')
        return ok({ items: memory.list(scope, 50) })
      },
    },
    {
      method: 'DELETE',
      path: '/api/douyin/memory',
      handler: (req) => {
        const id = req.query?.id
        if (!id) return bad('需要 id')
        return ok({ deleted: memory.forget(id) })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/capabilities',
      handler: () => ok({ items: deps.capabilitiesProvider?.() ?? deps.capabilities ?? [] }),
    },
    {
      method: 'GET',
      path: '/api/douyin/drafts',
      handler: (req) => {
        const status = req.query?.status ?? 'pending'
        return ok({ items: listDrafts(deps.db, status, Math.min(Number(req.query?.limit ?? 50) || 50, 200)) })
      },
    },
    {
      method: 'POST',
      path: '/api/douyin/drafts',
      handler: (req) => {
        const body = req.body as { id?: string; action?: 'approve' | 'reject' | 'edit'; content?: string } | undefined
        if (!body?.id || !body.action) return bad('需要 id 与 action')
        const draft = getDraft(deps.db, body.id)
        if (!draft) return { status: 404, body: { error: '草稿不存在' } }
        if (draft.status !== 'pending') return bad(`草稿状态为 ${draft.status}，不能再次处理`)

        if (body.action === 'edit') {
          if (typeof body.content !== 'string' || !body.content.trim()) return bad('编辑需要 content')
          return ok({ draft: updateDraft(deps.db, body.id, { content: body.content }) })
        }
        if (body.action === 'reject') {
          return ok({ draft: updateDraft(deps.db, body.id, { status: 'rejected', reason: 'manual_reject' }) })
        }
        // approve：先复检当前配置允许不允许发（不信任草稿生成时的判断）
        const cfg = deps.getConfig()
        const target = draft.target_json ? (JSON.parse(draft.target_json) as { kind?: string }) : null
        if (!target?.kind) return bad('草稿缺少发送目标')
        const featureOn =
          target.kind === 'dm' ? cfg.features.privateMessage.enabled : target.kind === 'group' ? cfg.features.group.enabled : true
        if (!featureOn) return bad('对应功能已关闭，拒绝批准')
        if (cfg.runtime.emergencyStop) return bad('全局急停中，拒绝批准')
        return ok({ draft: updateDraft(deps.db, body.id, { status: 'approved' }) })
      },
    },
    {
      method: 'GET',
      path: '/console',
      handler: () => ({ status: 200, body: renderConsole(), contentType: 'text/html; charset=utf-8' }),
    },
  ]
}

/** 把路由适配成 ctx.webServer.register 需要的形状 */
export function toServerRoutes(routes: Route[]) {
  return routes.map((r) => ({
    method: r.method,
    path: r.path,
    handler: async (req: { query?: Record<string, string>; body?: unknown }) => r.handler(req),
  }))
}
