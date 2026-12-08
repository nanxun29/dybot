import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DouyinConfig } from './config/schema.ts'
import { loadConfig, saveConfig } from './config/load.ts'
import { createMockChannel } from './channel/mock-adapter.ts'
import type { DouyinChannel } from './channel/contract.ts'
import { openDb, type Db } from './store/db.ts'
import { Pipeline } from './runtime/pipeline.ts'
import { Scheduler } from './runtime/scheduler.ts'
import { WatcherBus } from './runtime/watchers.ts'
import { createPersonaStore, buildPersonaPrompt } from './agent/persona.ts'
import { createMemoryStore, readableScopes, writeScope } from './agent/memory.ts'
import { createMoodStore, createRelationshipStore } from './agent/relationship.ts'
import { extractCandidates, worthRemembering } from './agent/extract.ts'
import { buildInjection, wrapUntrusted } from './agent/context.ts'
import { createVideoCache } from './media/content.ts'
import { createRoutes, toServerRoutes, type Route } from './web/routes.ts'

export const name = 'dsh-aurabot-douyin'
export const inject = ['agents', 'sessions', 'systemPrompt', 'llm']

/** DSH 传给插件的 ctx（只声明用到的部分，便于脱离宿主测试） */
export interface PluginCtx {
  effect?: (fn: () => () => void, label?: string) => void
  on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | void
  webServer?: { register: (route: { path: string; method?: string; handler: unknown }) => () => void }
  systemPrompt?: { variable: (n: string, fn: (...args: unknown[]) => string) => () => void }
  logger?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void }
  dshHome?: string
  [k: string]: unknown
}

export interface Runtime {
  config: DouyinConfig
  db: Db
  pipeline: Pipeline
  bus: WatcherBus
  owner: DouyinChannel
  avatar: DouyinChannel
  persona: ReturnType<typeof createPersonaStore>
  memory: ReturnType<typeof createMemoryStore>
  relationship: ReturnType<typeof createRelationshipStore>
  mood: ReturnType<typeof createMoodStore>
  videoCache: ReturnType<typeof createVideoCache>
  routes: Route[]
  /** 组装给 agent/pre-step 的注入文本（含人格、关系、心情、记忆） */
  buildPrompt: (input: { text?: string; surface?: 'dm' | 'group' | 'comment' | 'owner'; contactUid?: string; groupId?: string; isOwnerContact?: boolean }) => string
  /** 抽取并写入长期记忆；返回写入条数 */
  rememberFrom: (input: { text: string; surface: 'dm' | 'group' | 'comment' | 'owner'; contactUid?: string; groupId?: string; importance?: number }) => number
  dispose: () => void
}

export interface CreateRuntimeOptions {
  dshHome: string
  configPath?: string
  config?: DouyinConfig
  avatar?: DouyinChannel
  owner?: DouyinChannel
  compose?: ConstructorParameters<typeof Pipeline>[0]['compose']
  now?: () => number
}

export function createRuntime(opts: CreateRuntimeOptions): Runtime {
  const configPath =
    opts.configPath ?? join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'config.json')
  const loaded = loadConfig(opts.config ? undefined : configPath)
  const config = opts.config ?? loaded.config

  if (!loaded.ok) {
    for (const e of loaded.errors) console.error(`[dsh-aurabot-douyin] 配置错误 ${e.path}: ${e.message}`)
  }

  const dbPath = join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'state.sqlite')
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = openDb(dbPath)

  // PR-8 之前只有 Mock 通道；真实通道在 channel/cdp 就绪后替换这两行
  const owner = opts.owner ?? createMockChannel({ role: 'owner', loggedIn: false })
  const avatar = opts.avatar ?? createMockChannel({ role: 'avatar', loggedIn: false })

  const pipeline = new Pipeline({
    db,
    getConfig: () => config,
    avatar,
    owner,
    scheduler: new Scheduler({ maxConcurrent: config.runtime.limits.maxConcurrentSessions }),
    compose: opts.compose,
    now: opts.now,
  })
  pipeline.resume()

  const persona = createPersonaStore(db)
  const memory = createMemoryStore(db)
  const relationship = createRelationshipStore(db, {
    enabled: () => config.memory.enabled,
    now: opts.now,
  })
  const mood = createMoodStore(db, { enabled: () => config.memory.enabled, now: opts.now })
  const videoCache = createVideoCache(db)

  const bus = new WatcherBus({
    pipeline,
    owner,
    avatar,
    ctx: { ownerUid: config.accounts.owner.uid, avatarUid: config.accounts.avatar.uid },
    watchWorks: () =>
      config.features.creatorWatch.enabled
        ? config.works.filter((w) => w.watch !== false).map((w) => w.id)
        : [],
    now: opts.now,
  })

  const buildPrompt: Runtime['buildPrompt'] = (input) => {
    const active = persona.active()
    const scopes = readableScopes({
      kind: input.surface === 'owner' ? 'owner' : input.surface === 'group' ? 'group' : input.surface === 'comment' ? 'comment' : 'dm',
      contactUid: input.contactUid,
      groupId: input.groupId,
      isOwnerContact: input.isOwnerContact,
    })
    const recalled = config.memory.enabled && input.text
      ? memory.recall({
          query: input.text,
          scopes,
          limit: config.memory.recallLimit,
          importanceFloor: config.memory.importanceFloor,
          halfLifeDays: config.memory.decayHalfLifeDays,
          bm25: config.memory.bm25,
          now: opts.now?.(),
        })
      : []

    return buildInjection({
      personaPrompt: active ? buildPersonaPrompt(active) : undefined,
      surface: input.surface,
      recalled,
      relationship: input.contactUid ? relationship.get(input.contactUid) : undefined,
      mood: config.memory.enabled ? mood.describe() : '',
    })
  }

  const rememberFrom: Runtime['rememberFrom'] = (input) => {
    if (!config.memory.enabled || !config.memory.automaticExtraction) return 0
    const candidates = extractCandidates(input.text).filter(worthRemembering)
    if (!candidates.length) return 0
    const scope = writeScope({
      kind: input.surface === 'owner' ? 'owner' : input.surface === 'group' ? 'group' : input.surface === 'comment' ? 'comment' : 'dm',
      contactUid: input.contactUid,
      groupId: input.groupId,
    })
    let n = 0
    for (const c of candidates) {
      memory.remember({
        scope,
        kind: c.kind,
        text: c.text,
        importance: Math.min(1, c.importance + (input.importance ?? 0)),
        contactUid: input.contactUid,
        sourceRef: 'auto_extract',
        now: opts.now?.(),
      })
      n += 1
    }
    return n
  }

  const routes = createRoutes({
    db,
    getConfig: () => config,
    setConfig: (next) => {
      if (!opts.config) {
        const saved = saveConfig(configPath, next)
        if (!saved.ok) return { ok: false, errors: saved.errors }
      }
      Object.assign(config, next)
      return { ok: true, errors: [] }
    },
    capabilities: [
      { id: 'dm.read', support: '尚未验证', reason: '当前插件入口仅装配 Mock 通道' },
      { id: 'ws.passive', support: '真实环境验证（机制）' },
      { id: 'comment.read', support: '尚未验证' },
      { id: 'mention.owner', support: '尚未验证' },
      { id: 'group.chat', support: '尚未验证' },
      { id: 'video.understand', support: '尚未验证' },
    ],
    now: opts.now,
  })

  return {
    config,
    db,
    pipeline,
    bus,
    owner,
    avatar,
    persona,
    memory,
    relationship,
    mood,
    videoCache,
    routes,
    buildPrompt,
    rememberFrom,
    dispose: () => {
      bus.stop()
      try {
        db.close()
      } catch {
        /* 已关闭 */
      }
    },
  }
}

/**
 * DSH 插件入口。
 * 当前只装配 Mock 通道：即使被加载也不会发出真实消息。
 */
export function apply(ctx: PluginCtx): (() => void) | undefined {
  const dshHome = ctx.dshHome ?? process.env.DSH_HOME ?? process.cwd()
  const runtime = createRuntime({ dshHome })

  ctx.systemPrompt?.variable('aurabot_douyin_persona', () => {
    const active = runtime.persona.active()
    return active ? buildPersonaPrompt(active) : runtime.config.accounts.avatar.nickname || '抖音分身'
  })

  // Web 管理接口（P5 页面在 DSH slots 里，这里先挂 API）
  for (const route of toServerRoutes(runtime.routes)) {
    try {
      ctx.webServer?.register({ path: route.path, method: route.method, handler: route.handler })
    } catch (e) {
      ctx.logger?.warn?.(`[dsh-aurabot-douyin] 注册路由失败 ${route.path}: ${(e as Error).message}`)
    }
  }

  ctx.logger?.info?.(`[dsh-aurabot-douyin] 已加载（${runtime.config.runtime.mode}），通道=mock`)

  const disposer = () => runtime.dispose()
  ctx.effect?.(() => disposer, 'dsh-aurabot-douyin: 生命周期')
  return disposer
}

export { wrapUntrusted }
