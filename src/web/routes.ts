import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Db } from '../store/db.ts'
import type { DouyinChannel } from '../channel/contract.ts'
import type { DouyinConfig } from '../config/schema.ts'
import type { SendTarget } from '../types.ts'
import { validateConfig } from '../config/validate.ts'
import { createMemoryStore } from '../agent/memory.ts'
import {
  createDraft,
  deleteDshSession,
  getDraft,
  listDrafts,
  listDshSessions,
  updateDraft,
} from '../store/repos.ts'
import { createPersonaStore, buildPersonaPrompt } from '../agent/persona.ts'
import { detectImageMime, type StickerStore } from '../agent/stickers.ts'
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
  /** 仅由 DSH webServer 注入真实 Peer 时置 true，绝不从 HTTP 请求头信任 */
  dshAuthenticated?: boolean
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
  getChannels?: () => { owner: DouyinChannel; avatar: DouyinChannel }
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
  draftEvent?: (id: string) => Promise<{ status: string; reason: string }>
  sendDraft?: (id: string) => Promise<{ status: string; reason: string }>
  /** 可选 DouYin_Spider sidecar 地址（用于 DSH 面板扫码登录与状态查看） */
  spiderEndpoint?: () => string | undefined
  /** 当前生效的通道后端名（upstream / spider / legacy） */
  activeBackend?: () => string
  /** 测试可注入假 fetch，生产默认使用全局 fetch */
  spiderFetch?: typeof fetch
  /** 可选：从本地已登录浏览器容器提取指定角色凭证并导入 Spider */
  syncBrowserToSpider?: (role: 'owner' | 'avatar') => Promise<{ ok: boolean; status: number; body: Record<string, unknown> }>
  /** 可选：表情包库 */
  stickers?: StickerStore
  /** 可选：对已收藏表情包触发一次 AI 识图打标与语义描述 */
  analyzeSticker?: (md5: string) => Promise<{ ok: boolean; item?: unknown; error?: string }>
  now?: () => number
}

const ok = (body: unknown): WebResponse => ({ status: 200, body })
const bad = (message: string): WebResponse => ({ status: 400, body: { error: message } })

export function createRoutes(deps: WebDeps): Route[] {
  const now = deps.now ?? (() => Date.now())
  const memory = createMemoryStore(deps.db)
  const persona = createPersonaStore(deps.db)
  const spiderFetch = deps.spiderFetch ?? globalThis.fetch

  const resolveSpiderEndpoint = (): string | undefined => {
    const raw = (deps.spiderEndpoint?.() ?? '').trim()
    return raw ? raw.replace(/\/+$/, '') : undefined
  }

  const proxySpider = async (
    path: string,
    init?: { method?: string; timeoutMs?: number },
  ): Promise<{ ok: true; status: number; body: Record<string, unknown> } | { ok: false; status: number; error: string }> => {
    const endpoint = resolveSpiderEndpoint()
    if (!endpoint) return { ok: false, status: 503, error: '未配置 DOUYIN_SPIDER_ENDPOINT（请先以 --profile spider 启动轻量协议服务）' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), init?.timeoutMs ?? 8_000)
    try {
      const res = await spiderFetch(`${endpoint}${path}`, {
        method: init?.method ?? 'GET',
        signal: controller.signal,
      })
      const text = await res.text()
      let body: Record<string, unknown> = {}
      try {
        body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
      } catch {
        return { ok: false, status: 502, error: `Spider 服务返回非 JSON（HTTP ${res.status}）` }
      }
      return { ok: true, status: res.status, body }
    } catch (e) {
      const msg = (e as Error)?.name === 'AbortError' ? '连接 Spider 服务超时' : String((e as Error)?.message ?? e)
      return { ok: false, status: 503, error: msg }
    } finally {
      clearTimeout(timer)
    }
  }

  const guard = (req: WebRequest): WebResponse | undefined => {
    if (req.dshAuthenticated === true) return undefined // 已通过 DSH 宿主认证的 Peer，免输第二遍令牌
    const token = deps.adminToken?.()
    if (!token) return undefined // 未配置：允许（能力清单会标注未受保护）
    const got = req.headers?.['x-dybo-token'] ?? req.query?.token
    if (got === token) return undefined
    return { status: 401, body: { error: '需要管理员令牌（x-dybo-token）' } }
  }

  const raw: Route[] = [
    {
      method: 'GET', path: '/api/douyin/upstream',
      handler: () => {
        const channels = deps.getChannels?.()
        return ok({ items: channels ? Object.entries(channels).map(([role, channel]) => ({
          role, backend: channel.backend ?? (channel.upstream ? 'upstream' : 'legacy'),
          methods: channel.upstream?.methods ?? [], commands: channel.upstream?.commands ?? [],
        })) : [] })
      },
    },
    {
      method: 'POST', path: '/api/douyin/upstream',
      handler: async req => {
        const body = req.body as { role?: string; method?: string; args?: Record<string, unknown> } | undefined
        if (!body || !['owner', 'avatar'].includes(body.role ?? '') || typeof body.method !== 'string') return bad('需要 role 与 method')
        const channel = deps.getChannels?.()[body.role as 'owner' | 'avatar']
        if (!channel?.upstream) return { status: 503, body: { error: '完整上游通道未连接' } }
        if (!channel.upstream.methods.includes(body.method)) return bad('未知的上游方法')
        if (body.args && (typeof body.args !== 'object' || Array.isArray(body.args))) return bad('args 必须是对象')
        const args = body.args ?? {}
        const writeMethods = new Set(['like','favorite','comment','commentReply','commentDelete','dmSend','notifyReply','smsCode'])
        const preview = (['like','favorite'].includes(body.method) && args.dryRun === true) || (body.method === 'comment' && args.draftOnly !== false)
        if (writeMethods.has(body.method)) {
          if (channel.readOnly) return { status: 403, body: { error: 'owner_readonly' } }
          const cfg = deps.getConfig()
          if (!preview && (!cfg.runtime.enabled || cfg.runtime.emergencyStop || !['auto','approval'].includes(cfg.runtime.mode))) return bad('当前模式不允许真实写入；预览和草稿入口仍可使用')
          if (!preview && args.confirm !== true) return bad('真实写入需要 confirm:true')
        }
        return ok(await channel.upstream.invoke(body.method, args))
      },
    },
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
      method: 'POST',
      path: '/api/douyin/inbox/draft',
      handler: async (req) => {
        const id = (req.body as { eventId?: unknown } | undefined)?.eventId
        if (typeof id !== 'string' || !id) return bad('需要 eventId')
        if (deps.getConfig().runtime.mode !== 'draft') return bad('仅在全局 draft 模式下可为观察事件生成草稿')
        const event = deps.db.prepare('SELECT status FROM events WHERE id = ?').get(id) as { status: string } | undefined
        if (!event) return { status: 404, body: { error: '事件不存在' } }
        if (event.status !== 'recorded') return bad('只允许处理已观察记录的事件')
        if (!deps.draftEvent) return { status: 501, body: { error: '草稿生成未接线' } }
        return ok(await deps.draftEvent(id))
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
        const body = req.body as
          | { rollbackVersion?: number; name?: string; identity?: string; traits?: string[]; style?: string; boundaries?: string[] }
          | undefined
        if (typeof body?.rollbackVersion === 'number' && Number.isInteger(body.rollbackVersion) && body.rollbackVersion > 0) {
          const rolled = persona.rollback('main', body.rollbackVersion)
          if (!rolled) return { status: 404, body: { error: `人格版本 v${body.rollbackVersion} 不存在` } }
          return ok({ saved: true, rollback: true, version: rolled.version })
        }
        if (!body?.name || !body.identity) return bad('name 与 identity 必填')
        const saved = persona.save(
          {
            name: body.name,
            identity: body.identity,
            traits: body.traits ?? [],
            style: body.style ?? '',
            boundaries: body.boundaries ?? [],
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
        const scope = (req.query?.scope ?? '').trim()
        const q = (req.query?.q ?? '').trim()
        const limit = Math.min(Math.max(1, Number(req.query?.limit ?? 80) || 80), 200)
        const scopes = memory.listScopes()
        if (q) {
          const searchScopes = scope && scope !== '*' ? [scope] : ['*']
          return ok({ items: memory.recall({ query: q, scopes: searchScopes, limit, now: now() }), scopes })
        }
        return ok({ items: memory.list(scope || '*', limit), scopes })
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
        const retryBeforeInput = body.action === 'approve' && draft.status === 'send_failed' && draft.reason === 'E_INPUT_NOT_EMPTY'
        if (draft.status !== 'pending' && !retryBeforeInput) return bad(`草稿状态为 ${draft.status}，不能再次处理`)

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
            activeBackend: deps.activeBackend?.() || 'upstream',
            spiderEndpointConfigured: Boolean(resolveSpiderEndpoint()),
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
    {
      method: 'GET',
      path: '/api/douyin/spider/status',
      handler: async () => {
        const endpoint = resolveSpiderEndpoint()
        const activeBackend = deps.activeBackend?.() || 'upstream'
        if (!endpoint) {
          return ok({
            configured: false,
            reachable: false,
            activeBackend,
            error: '未配置 DOUYIN_SPIDER_ENDPOINT',
          })
        }
        const res = await proxySpider('/auth/status', { timeoutMs: 6_000 })
        if (!res.ok) {
          return ok({
            configured: true,
            reachable: false,
            activeBackend,
            error: res.error,
          })
        }
        return ok({
          configured: true,
          reachable: res.status >= 200 && res.status < 300,
          activeBackend,
          ...res.body,
        })
      },
    },
    {
      method: 'POST',
      path: '/api/douyin/spider/qr',
      handler: async (req) => {
        const body = (req.body ?? {}) as { role?: string; timeout?: number }
        const role = String(body.role ?? req.query?.role ?? '').trim().toLowerCase()
        if (role !== 'owner' && role !== 'avatar') return bad('需要 role=owner 或 avatar')
        const qs = new URLSearchParams({ role })
        if (typeof body.timeout === 'number' && Number.isFinite(body.timeout)) {
          qs.set('timeout', String(Math.round(body.timeout)))
        }
        const res = await proxySpider(`/auth/qr?${qs}`, { method: 'POST', timeoutMs: 25_000 })
        if (!res.ok) return { status: res.status, body: { ok: false, error: res.error } }
        return { status: res.status, body: res.body }
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/spider/qr/status',
      handler: async (req) => {
        const role = String(req.query?.role ?? '').trim().toLowerCase()
        if (role !== 'owner' && role !== 'avatar') return bad('需要 role=owner 或 avatar')
        const qs = new URLSearchParams({ role })
        if (req.query?.sessionId) qs.set('sessionId', req.query.sessionId)
        const res = await proxySpider(`/auth/qr/status?${qs}`, { timeoutMs: 8_000 })
        if (!res.ok) return { status: res.status, body: { ok: false, error: res.error } }
        return { status: res.status, body: res.body }
      },
    },
    {
      method: 'DELETE',
      path: '/api/douyin/spider/session',
      handler: async (req) => {
        const role = String(req.query?.role ?? '').trim().toLowerCase()
        if (role !== 'owner' && role !== 'avatar') return bad('需要 role=owner 或 avatar')
        const res = await proxySpider(`/auth/session?role=${encodeURIComponent(role)}`, { method: 'DELETE', timeoutMs: 8_000 })
        if (!res.ok) return { status: res.status, body: { ok: false, error: res.error } }
        return { status: res.status, body: res.body }
      },
    },
    {
      method: 'POST',
      path: '/api/douyin/spider/sync-browser',
      handler: async (req) => {
        if (!deps.syncBrowserToSpider) {
          return { status: 501, body: { ok: false, error: '当前环境未启用本地浏览器凭证同步' } }
        }
        const body = (req.body ?? {}) as { role?: string }
        const rawRole = String(body.role ?? req.query?.role ?? 'both').trim().toLowerCase()
        const roles: Array<'owner' | 'avatar'> =
          rawRole === 'both' ? ['owner', 'avatar'] : rawRole === 'owner' || rawRole === 'avatar' ? [rawRole] : []
        if (!roles.length) return bad('需要 role=owner、avatar 或 both')
        const results: Record<string, unknown> = {}
        let allOk = true
        for (const r of roles) {
          try {
            const out = await deps.syncBrowserToSpider(r)
            results[r] = out.body
            if (!out.ok) allOk = false
          } catch (e) {
            allOk = false
            results[r] = { ok: false, error: String((e as Error)?.message ?? e) }
          }
        }
        return { status: allOk ? 200 : 502, body: { ok: allOk, results } }
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/sessions',
      handler: (req) => {
        const limit = Math.min(Number(req.query?.limit ?? 100) || 100, 200)
        return ok({ items: listDshSessions(deps.db).slice(0, limit) })
      },
    },
    {
      method: 'DELETE',
      path: '/api/douyin/sessions',
      handler: (req) => {
        const key = String(req.query?.key ?? '').trim()
        if (!key) return bad('需要 key')
        return ok({ deleted: deleteDshSession(deps.db, key) })
      },
    },
    {
      method: 'GET',
      path: '/api/douyin/stickers',
      handler: () => ok({ items: deps.stickers ? deps.stickers.list() : [] }),
    },
    {
      method: 'GET',
      path: '/api/douyin/stickers/file',
      handler: (req) => {
        const md5 = String(req.query?.md5 ?? '').trim()
        if (!md5 || !/^[a-f0-9]{16,64}$/i.test(md5)) return bad('需要有效 md5')
        if (!deps.stickers) return { status: 404, body: { error: '表情包库未启用' } }
        const hit = deps.stickers.list().find((s) => s.md5 === md5)
        if (!hit) return { status: 404, body: { error: '表情包不存在' } }
        const b64 = deps.stickers.readBase64(hit)
        if (!b64) return { status: 404, body: { error: '表情包文件缺失' } }
        return {
          status: 200,
          body: Buffer.from(b64, 'base64'),
          contentType: hit.mime || 'image/png',
        }
      },
    },
    {
      method: 'PUT',
      path: '/api/douyin/stickers',
      handler: (req) => {
        if (!deps.stickers) return { status: 501, body: { error: '表情包库未启用' } }
        const body = req.body as { md5?: string; name?: string; tags?: string[]; desc?: string } | undefined
        const md5 = String(body?.md5 ?? '').trim()
        if (!md5) return bad('需要 md5')
        const tags = Array.isArray(body?.tags) ? body.tags.map((x) => String(x).trim()).filter(Boolean) : undefined
        const updated = deps.stickers.updateMeta(md5, {
          ...(body?.name !== undefined ? { name: String(body.name) } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(body?.desc !== undefined ? { desc: String(body.desc) } : {}),
        })
        if (!updated) return { status: 404, body: { error: '表情包不存在' } }
        return ok({ item: updated })
      },
    },
    {
      method: 'POST',
      path: '/api/douyin/stickers/analyze',
      handler: async (req) => {
        if (!deps.analyzeSticker) return { status: 501, body: { error: '当前环境未启用 AI 表情识图' } }
        const body = req.body as { md5?: string } | undefined
        const md5 = String(body?.md5 ?? req.query?.md5 ?? '').trim()
        if (!md5) return bad('需要 md5')
        const res = await deps.analyzeSticker(md5)
        if (!res.ok) return { status: 400, body: { ok: false, error: res.error || '识图失败' } }
        return ok({ ok: true, item: res.item })
      },
    },
    {
      method: 'DELETE',
      path: '/api/douyin/stickers',
      handler: (req) => {
        const md5 = String(req.query?.md5 ?? '').trim()
        if (!md5) return bad('需要 md5')
        return ok({ deleted: deps.stickers ? deps.stickers.remove(md5) : false })
      },
    },
    {
      method: 'POST',
      path: '/api/douyin/send-media',
      handler: async (req) => {
        const cfg = deps.getConfig()
        if (cfg.runtime.emergencyStop) return bad('全局急停中，禁止发送媒体')
        const channels = deps.getChannels?.()
        const avatar = channels?.avatar
        if (!avatar) return { status: 503, body: { error: 'Avatar 通道未就绪' } }
        if (avatar.readOnly) return { status: 403, body: { error: 'E_OWNER_READONLY' } }

        const body = req.body as
          | {
              target?: SendTarget
              media?: { kind?: string; dataBase64?: string; mime?: string; md5?: string; workId?: string; name?: string }
            }
          | undefined
        const target = body?.target
        if (!target || (target.kind !== 'dm' && target.kind !== 'group')) {
          return bad('仅支持向 dm 或 group 目标发送媒体（公开评论不支持发图/发媒体）')
        }
        if (target.kind === 'dm' && !target.conversationId) return bad('dm 目标缺少 conversationId')
        if (target.kind === 'group' && !target.groupId) return bad('group 目标缺少 groupId')

        const m = body?.media
        if (!m?.kind) return bad('需要 media.kind')
        const opId = `panel-media:${now()}`

        if (m.kind === 'image') {
          const b64 = String(m.dataBase64 ?? '').trim()
          if (!b64) return bad('image 需要 dataBase64')
          const rawBuf = Buffer.from(b64, 'base64')
          if (!rawBuf.length || rawBuf.length > 8 * 1024 * 1024) return bad('图片体积无效或超过 8MB')
          const mime = detectImageMime(rawBuf)
          if (!mime.startsWith('image/')) return bad('无效的图片二进制格式')
          const receipt = await avatar.send(
            { target, content: '', media: { kind: 'image', base64: b64, mime, gif: mime === 'image/gif', filename: m.name } },
            opId,
          )
          return ok({ sent: receipt.status === 'confirmed', receipt })
        }

        if (m.kind === 'sticker') {
          const md5 = String(m.md5 ?? '').trim()
          if (!md5 || !deps.stickers) return bad('需要有效的表情包 md5')
          const hit = deps.stickers.list().find((s) => s.md5 === md5)
          if (!hit) return { status: 404, body: { error: '表情包不存在' } }
          const b64 = deps.stickers.readBase64(hit)
          if (!hit.stickerMeta && !b64) return { status: 404, body: { error: '表情包本地文件已丢失' } }
          const receipt = await avatar.send(
            {
              target,
              content: '',
              media: {
                kind: 'sticker',
                mime: hit.mime,
                filename: hit.name,
                gif: hit.mime === 'image/gif',
                ...(b64 ? { base64: b64 } : {}),
                ...(hit.stickerMeta ? { stickerMeta: hit.stickerMeta } : {}),
              },
            },
            opId,
          )
          if (receipt.status === 'confirmed') deps.stickers.markUsed(hit.md5)
          return ok({ sent: receipt.status === 'confirmed', receipt })
        }

        if (m.kind === 'share_aweme') {
          const workId = String(m.workId ?? '').trim()
          if (!workId) return bad('share_aweme 需要 workId')
          const receipt = await avatar.send({ target, content: '', media: { kind: 'share_aweme', workId } }, opId)
          return ok({ sent: receipt.status === 'confirmed', receipt })
        }

        return bad(`不支持的媒体类型：${m.kind}`)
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

type AuthRequestLike = {
  headers?: Headers | Readonly<Record<string, string | readonly string[] | undefined>>
  url?: URL
}

function hasExplicitAdminToken(request: AuthRequestLike | undefined): boolean {
  if (!request) return false
  const h = request.headers
  if (h) {
    if (typeof (h as Headers).get === 'function') {
      if ((h as Headers).get('x-dybo-token')) return true
    } else {
      const rec = h as Readonly<Record<string, string | readonly string[] | undefined>>
      for (const [k, v] of Object.entries(rec)) {
        if (k.toLowerCase() === 'x-dybo-token' && (Array.isArray(v) ? v.some(Boolean) : Boolean(v))) return true
      }
    }
  }
  return Boolean(request.url?.searchParams?.get('token'))
}

/** DSH WebServer registers one Node HTTP handler per path, not per method. */
export function toServerRoutes(routes: Route[]) {
  return [...new Set(routes.map((r) => r.path))].map((path) => ({
    kind: 'exact' as const,
    // 混合鉴权：/console 供容器健康检查与兜底页访问保持 anonymous；
    // /api/* 若携带显式 x-dybo-token/?token= 则放给业务 guard 核验 DYBO_ADMIN_TOKEN，
    // 否则走 DSH required 鉴权（DSH 内登录态免输第二遍密码，未登录外部请求由 DSH 直接 401 拦下）。
    auth: path.startsWith('/api/')
      ? ((request: AuthRequestLike) => (hasExplicitAdminToken(request) ? 'anonymous' : 'required'))
      : ('anonymous' as const),
    path,
    handler: async (req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> => {
      const matches = routes.filter((r) => r.path === path)
      const route = matches.find((r) => r.method === req.method)
      const respond = (response: WebResponse) => {
        const ct = response.contentType ?? 'application/json; charset=utf-8'
        const headers: Record<string, string> = { 'Content-Type': ct }
        if (Buffer.isBuffer(response.body)) {
          headers['Cache-Control'] = 'private, max-age=3600'
          res.writeHead(response.status, headers)
          res.end(response.body)
          return
        }
        res.writeHead(response.status, headers)
        res.end(ct.startsWith('text/html') ? String(response.body) : JSON.stringify(response.body))
      }
      if (!route) {
        req.resume()
        res.setHeader('Allow', matches.map((r) => r.method).join(', '))
        respond({ status: 405, body: { error: 'method_not_allowed' } })
        return
      }
      try {
        const url = new URL(req.url ?? path, 'http://localhost')
        const headers = Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : value]))
        let body: unknown
        if (req.method !== 'GET') {
          const chunks: Buffer[] = []
          let bytes = 0
          const maxBodyBytes = path === '/api/douyin/send-media' ? 12 * 1024 * 1024 : 1024 * 1024
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            bytes += buf.length
            if (bytes > maxBodyBytes) { req.resume(); respond({ status: 413, body: { error: 'body_too_large' } }); return }
            chunks.push(buf)
          }
          const raw = Buffer.concat(chunks).toString('utf8')
          if (raw.trim()) {
            try { body = JSON.parse(raw) } catch { respond({ status: 400, body: { error: 'invalid_json' } }); return }
          }
        }
        respond(await route.handler({
          query: Object.fromEntries(url.searchParams),
          headers,
          body,
          dshAuthenticated: peer !== undefined && peer !== null,
        }))
      } catch {
        if (!res.headersSent) respond({ status: 500, body: { error: 'internal_error' } })
        else res.end()
      }
    },
  }))
}
