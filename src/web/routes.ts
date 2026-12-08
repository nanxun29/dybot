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
  headers?: Record<string, string | undefined>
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
  handler: (req: WebRequest) => WebResponse | Promise<WebResponse>
}

export interface WebDeps {
  db: Db
  getConfig: () => DouyinConfig
  setConfig?: (next: DouyinConfig) => { ok: boolean; errors: Array<{ path: string; message: string }> }
  capabilities?: Array<{ id: string; support: string; reason?: string }>
  /** 动态能力清单（优先于静态数组） */
  capabilitiesProvider?: () => Array<{ id: string; support: string; reason?: string }>
  /**
   * 管理员令牌。配置后所有 /api 请求必须带 `x-dybo-token` 或 `?token=`。
   * 未配置时控制台是**裸奔**的——能力清单会显式标出来，不假装安全。
   */
  adminToken?: () => string | undefined
  /** 急停开关（真实生效：改配置里的 emergencyStop） */
  setEmergencyStop?: (on: boolean) => { ok: boolean; errors: Array<{ path: string; message: string }> }
  /** 批准草稿后的真实发送（重新过闸门，不信任草稿生成时的判断） */
  sendDraft?: (id: string) => Promise<{ status: string; reason: string }>
  now?: () => number
}

const ok = (body: unknown): WebResponse => ({ status: 200, body })
const bad = (message: string): WebResponse => ({ status: 400, body: { error: message } })

export function createRoutes(deps: WebDeps): Route[] {
  const now = deps.now ?? (() => Date.now())
  const memory = createMemoryStore(deps.db)
  const persona = createPersonaStore(deps.db)

  const guard = (req: WebRequest): WebResponse | undefined => {
    const token = deps.adminToken?.()
    if (!token) return undefined // 未配置：允许（能力清单会标注未受保护）
    const got = req.headers?.['x-dybo-token'] ?? req.query?.token
    if (got === token) return undefined
    return { status: 401, body: { error: '需要管理员令牌（x-dybo-token）' } }
  }

  const raw: Route[] = [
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
      handler: async (req) => {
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

        const approved = updateDraft(deps.db, body.id, { status: 'approved' })
        if (!deps.sendDraft) return ok({ draft: approved, sent: false, note: '发送未接线' })

        const res = await deps.sendDraft(body.id)
        return ok({ draft: getDraft(deps.db, body.id) ?? approved, sent: res.status === 'sent', status: res.status, reason: res.reason })
      },
    },
    {
      method: 'GET',
      path: '/console',
      handler: () => ({ status: 200, body: renderConsole(), contentType: 'text/html; charset=utf-8' }),
    },

    {
      method: 'GET',
      path: '/api/douyin/contacts',
      handler: () => {
        const rows = deps.db
          .prepare(
            `SELECT c.uid, c.relation, c.note, c.first_seen, c.last_seen,
                    p.summary, p.facts_json,
                    (SELECT COUNT(*) FROM events e WHERE e.actor_id = c.uid) AS events,
                    (SELECT COUNT(*) FROM memory_items m WHERE m.contact_uid = c.uid) AS memories
             FROM contacts c LEFT JOIN contact_profile p ON p.uid = c.uid
             ORDER BY c.last_seen DESC LIMIT 200`,
          )
          .all() as Array<Record<string, unknown>>
        return ok({
          items: rows.map((r) => ({
            ...r,
            facts: r.facts_json ? (JSON.parse(String(r.facts_json)) as string[]) : [],
            facts_json: undefined,
          })),
        })
      },
    },
    {
      method: 'POST',
      path: '/api/douyin/contacts',
      handler: (req) => {
        if (!deps.setConfig) return { status: 501, body: { error: '配置写入未接线' } }
        const body = req.body as
          | { uid?: string; mode?: DouyinConfig['runtime']['mode']; autoReply?: boolean; relation?: 'trusted' | 'stranger' | 'owner'; mergeWindowMs?: number }
          | undefined
        if (!body?.uid) return bad('需要 uid')
        const cfg = deps.getConfig()
        const others = cfg.contacts.filter((c) => c.uid !== body.uid)
        const next: DouyinConfig = {
          ...cfg,
          contacts: [
            ...others,
            {
              uid: body.uid,
              ...(body.mode ? { mode: body.mode } : {}),
              ...(typeof body.autoReply === 'boolean' ? { autoReply: body.autoReply } : {}),
              ...(body.relation ? { relation: body.relation } : {}),
              ...(typeof body.mergeWindowMs === 'number' ? { mergeWindowMs: body.mergeWindowMs } : {}),
            },
          ],
        }
        const check = validateConfig(next)
        if (!check.ok) return { status: 400, body: { errors: check.errors } }
        const res = deps.setConfig(check.config)
        return res.ok ? ok({ saved: true, contacts: check.config.contacts }) : { status: 400, body: { errors: res.errors } }
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/groups',
      handler: () => {
        const rows = deps.db
          .prepare('SELECT group_id, COUNT(*) AS members, MAX(updated_at) AS updated_at FROM group_members GROUP BY group_id')
          .all() as Array<Record<string, unknown>>
        return ok({
          items: rows.map((g) => ({
            groupId: g.group_id,
            members: Number(g.members),
            updatedAt: g.updated_at,
            configured: (deps.getConfig().features.group.perGroup ?? {})[String(g.group_id)] ?? null,
          })),
        })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/groups/members',
      handler: (req) => {
        const gid = req.query?.groupId
        if (!gid) return bad('需要 groupId')
        const rows = deps.db
          .prepare('SELECT uid, name, role, updated_at FROM group_members WHERE group_id = ? ORDER BY uid')
          .all(gid) as Array<Record<string, unknown>>
        return ok({ groupId: gid, items: rows })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/works',
      handler: () => {
        const cfg = deps.getConfig()
        const cached = deps.db
          .prepare('SELECT work_id, MAX(created_at) AS at, COUNT(*) AS versions FROM video_cache GROUP BY work_id')
          .all() as Array<Record<string, unknown>>
        const cacheMap = new Map(cached.map((c) => [String(c.work_id), c]))
        const items = cfg.works.map((w) => ({
          workId: w.id,
          note: w.note,
          watch: w.watch !== false,
          monitorEnabled: cfg.features.creatorWatch.enabled,
          cachedAt: cacheMap.get(w.id)?.at ?? null,
          cacheVersions: Number(cacheMap.get(w.id)?.versions ?? 0),
          comments: Number(
            (
              deps.db.prepare("SELECT COUNT(*) AS c FROM events WHERE work_id = ? AND type LIKE 'comment%'").get(w.id) as {
                c: number
              }
            ).c,
          ),
          status: cfg.features.creatorWatch.enabled && w.watch !== false ? '监控中' : '已暂停',
        }))
        return ok({ items, trigger: cfg.features.creatorWatch.trigger, scope: cfg.features.creatorWatch.scope })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/videos',
      handler: () => {
        const rows = deps.db
          .prepare(
            `SELECT work_id, media_version, model_version, summary, timeline_json, frames_json, created_at
             FROM video_cache ORDER BY created_at DESC LIMIT 100`,
          )
          .all() as Array<Record<string, unknown>>
        return ok({
          items: rows.map((r) => ({
            workId: r.work_id,
            mediaVersion: r.media_version,
            modelVersion: r.model_version,
            summary: r.summary,
            frames: r.frames_json ? (JSON.parse(String(r.frames_json)) as unknown) : [],
            timeline: r.timeline_json ? (JSON.parse(String(r.timeline_json)) as unknown) : [],
            createdAt: r.created_at,
          })),
        })
      },
    },
    {
      method: 'DELETE',
      path: '/api/douyin/videos',
      handler: (req) => {
        const workId = req.query?.workId
        if (!workId) return bad('需要 workId')
        const res = deps.db.prepare('DELETE FROM video_cache WHERE work_id = ?').run(workId)
        return ok({ deleted: Number(res.changes ?? 0) })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/system',
      handler: () => {
        const cfg = deps.getConfig()
        return ok({
          accounts: {
            owner: { uid: cfg.accounts.owner.uid, profile: cfg.accounts.owner.profile, readOnly: true },
            avatar: { uid: cfg.accounts.avatar.uid, profile: cfg.accounts.avatar.profile },
          },
          channel: {
            deployMode: cfg.channel.browser.deployMode,
            cdpEndpoint: cfg.channel.browser.cdpEndpoint,
            passiveListen: cfg.channel.browser.passiveListen,
            unofficialApi: cfg.channel.unofficialApi,
          },
          media: {
            ffmpegPath: cfg.media.ffmpegPath || '(PATH)',
            visionModel: cfg.media.visionModel,
            maxFrames: cfg.media.maxFrames,
            maxVideoDurationSeconds: cfg.media.maxVideoDurationSeconds,
          },
          limits: cfg.runtime.limits,
          adminProtected: Boolean(deps.adminToken?.()),
          schemaVersion: cfg.schemaVersion,
        })
      },
    },
    {
      method: 'POST',
      path: '/api/douyin/emergency-stop',
      handler: (req) => {
        if (!deps.setEmergencyStop) return { status: 501, body: { error: '急停未接线' } }
        const on = (req.body as { on?: boolean } | undefined)?.on
        if (typeof on !== 'boolean') return bad('需要 { on: boolean }')
        const res = deps.setEmergencyStop(on)
        return res.ok ? ok({ emergencyStop: on }) : { status: 400, body: { errors: res.errors } }
      },
    },
  ]

  // 统一鉴权：/console 与静态资源不拦（控制台自己会要求填 token），API 全拦
  return raw.map((r) => ({
    ...r,
    handler: async (req: WebRequest) => {
      if (!r.path.startsWith('/api/')) return r.handler(req)
      const denied = guard(req)
      return denied ?? r.handler(req)
    },
  }))
}

/** 把路由适配成 ctx.webServer.register 需要的形状 */
export function toServerRoutes(routes: Route[]) {
  return routes.map((r) => ({
    method: r.method,
    path: r.path,
    handler: async (req: { query?: Record<string, string>; body?: unknown }) => r.handler(req),
  }))
}
