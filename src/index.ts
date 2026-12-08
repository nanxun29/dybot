import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DouyinConfig } from './config/schema.ts'
import { loadConfig, saveConfig } from './config/load.ts'
import { createMockChannel } from './channel/mock-adapter.ts'
import type { DouyinChannel } from './channel/contract.ts'
import type { ChannelEvent } from './types.ts'
import { openDb, type Db } from './store/db.ts'
import { createCursorStore, logAudit, upsertGroupMember } from './store/repos.ts'
import { Pipeline } from './runtime/pipeline.ts'
import { Scheduler } from './runtime/scheduler.ts'
import { WatcherBus } from './runtime/watchers.ts'
import { createPersonaStore, buildPersonaPrompt } from './agent/persona.ts'
import { createMemoryStore, readableScopes, writeScope } from './agent/memory.ts'
import { createMoodStore, createRelationshipStore } from './agent/relationship.ts'
import { extractCandidates, worthRemembering, extractWithRefiner } from './agent/extract.ts'
import { createProfileStore } from './agent/profile.ts'
import { buildInjection, wrapUntrusted } from './agent/context.ts'
import { createVideoCache } from './media/content.ts'
import { cleanupFrames } from './media/frames.ts'
import { createProcessRunner } from './media/runner.ts'
import { createRoutes, toServerRoutes, type Route } from './web/routes.ts'
import { bootstrapChannels, type BootstrapResult } from './runtime/bootstrap.ts'
import type { AgentHostCtx, AgentRunner } from './agent/dsh-agent.ts'
import { createComposer } from './agent/composer.ts'
import { createAgentTools, actorOf } from './agent/tools.ts'
import type { CapabilityEntry } from './capability/registry.ts'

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
  profile: ReturnType<typeof createProfileStore>
  routes: Route[]
  /** 组装给 agent/pre-step 的注入文本（含人格、关系、心情、记忆） */
  /** 把真实通道换进运行时（bootstrap 成功后调用） */
  useChannels: (next: { owner?: DouyinChannel; avatar?: DouyinChannel }) => void
  /** 把 DSH Agent 接进编排（bootstrap 成功后调用）；不可用时不接，任务停在 awaiting_agent */
  setAgent: (agent: AgentRunner) => void
  /** 记录装配结果：换通道、更新能力清单、启动 Watcher */
  setBoot: (boot: BootstrapResult) => void
  /** 装配结果（未完成时为 undefined） */
  readonly boot?: BootstrapResult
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
  let ownerRef: DouyinChannel = opts.owner ?? createMockChannel({ role: 'owner', loggedIn: false })
  let avatarRef: DouyinChannel = opts.avatar ?? createMockChannel({ role: 'avatar', loggedIn: false })
  const owner = ownerRef
  const avatar = avatarRef

  const pipeline = new Pipeline({
    db,
    getConfig: () => config,
    avatar,
    owner,
    scheduler: new Scheduler({ maxConcurrent: config.runtime.limits.maxConcurrentSessions }),
    compose: opts.compose,
    now: opts.now,
    onTurnComplete: async ({ event, text, replied }) => {
      if (!config.memory.enabled || !config.memory.automaticExtraction) return
      const contactUid = event.actorId
      const surface = event.type === 'dm.received' ? 'dm' : event.type.startsWith('group.') ? 'group' : 'comment'
      const candidates = extractCandidates(text).filter(worthRemembering)
      const scope = writeScope({ kind: surface, contactUid, groupId: event.groupId })
      for (const c of candidates) {
        memory.remember({
          scope,
          kind: c.kind,
          text: c.text,
          importance: c.importance,
          contactUid,
          sourceRef: event.id,
          now: opts.now?.(),
        })
      }
      if (contactUid && (surface === 'dm' || surface === 'group')) {
        const facts = candidates.filter((c) => c.kind === 'fact').map((c) => c.text)
        if (facts.length) profile.upsert({ uid: contactUid, facts, now: opts.now?.() })
      }
      if (replied && contactUid) {
        if (config.relationship.enabled) relationship.interact(contactUid, 0.02, `event:${event.id}`)
        if (config.mood.enabled) mood.nudge(0.05)
      }
    },
  })
  // 启动恢复：只 requeue 但不执行等于没恢复，放到装配完成后由 resumeAndRun 跑

  const persona = createPersonaStore(db)
  const memory = createMemoryStore(db)
  const relationship = createRelationshipStore(db, {
    enabled: () => config.relationship.enabled,
    now: opts.now,
    halfLifeDays: config.relationship.halfLifeDays,
  })
  const mood = createMoodStore(db, {
    enabled: () => config.mood.enabled,
    now: opts.now,
    halfLifeHours: config.mood.halfLifeHours,
  })
  const videoCache = createVideoCache(db)
  const profile = createProfileStore(db)

  const cursors = createCursorStore(db, opts.now)
  const groupMembers = (groupId: string, members: Array<{ uid: string; name?: string }>) => {
    for (const m of members) upsertGroupMember(db, groupId, m.uid, 'member', m.name, opts.now?.())
  }
  const bus = new WatcherBus({
    pipeline,
    owner,
    avatar,
    ctx: { ownerUid: config.accounts.owner.uid, avatarUid: config.accounts.avatar.uid },
    watchWorks: () =>
      config.features.creatorWatch.enabled
        ? config.works.filter((w) => w.watch !== false).map((w) => w.id)
        : [],
    cursors,
    onGroupMembers: groupMembers,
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
      mood: config.mood.enabled ? mood.describe() : '',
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
    // 事实类同时合并进人物档案（只对私信/群的真人联系人建档案）
    if (input.contactUid && (input.surface === 'dm' || input.surface === 'group')) {
      const facts = candidates.filter((c) => c.kind === 'fact').map((c) => c.text)
      if (facts.length) profile.upsert({ uid: input.contactUid, facts, now: opts.now?.() })
    }
    return n
  }

  let capabilitiesRef: CapabilityEntry[] = [
    { id: 'boot', support: '尚未验证', reason: '运行时装配尚未完成' },
  ]

  const routes = createRoutes({
    db,
    getConfig: () => config,
    setConfig: (next) => {
      if (!opts.config) {
        const saved = saveConfig(configPath, next)
        if (!saved.ok) return { ok: false, errors: saved.errors }
      }
      // 热更新：必须同时更新内存里的运行配置，Watcher/Router/媒体策略都读它
      Object.assign(config, next)
      return { ok: true, errors: [] }
    },
    capabilitiesProvider: () => capabilitiesRef,
    adminToken: () => process.env.DYBO_ADMIN_TOKEN || undefined,
    sendDraft: (id) => pipeline.sendDraft(id),
    setEmergencyStop: (on) => {
      const next: DouyinConfig = { ...config, runtime: { ...config.runtime, emergencyStop: on } }
      if (!opts.config) {
        const saved = saveConfig(configPath, next)
        if (!saved.ok) return { ok: false, errors: saved.errors }
      }
      Object.assign(config, next)
      // 急停立刻作用于在途任务：闸门每次发送前都现读配置
      logAudit(db, {
        stage: 'delivery',
        decision: on ? 'emergency_stop_on' : 'emergency_stop_off',
        reason: 'manual',
        at: opts.now?.() ?? Date.now(),
      })
      return { ok: true, errors: [] }
    },
    now: opts.now,
  })

  let busRef = bus
  let runtimeBoot: BootstrapResult | undefined

  // 通道代理：工具与 composer 都通过它访问「当前」Avatar 通道，
  // 避免 bootstrap 换通道后还握着旧引用（Mock）
  const avatarProxy = {
    get role() {
      return avatarRef.role
    },
    get readOnly() {
      return avatarRef.readOnly
    },
    status: () => avatarRef.status(),
    listComments: (i: Parameters<DouyinChannel['listComments']>[0]) => avatarRef.listComments(i),
    readThread: (i: Parameters<DouyinChannel['readThread']>[0]) => avatarRef.readThread(i),
    getWork: (i: Parameters<DouyinChannel['getWork']>[0]) => avatarRef.getWork(i),
    fetchMedia: (i: Parameters<DouyinChannel['fetchMedia']>[0]) => avatarRef.fetchMedia(i),
    extractFrames: (i: Parameters<DouyinChannel['extractFrames']>[0]) => avatarRef.extractFrames(i),
    listConversations: (i?: Parameters<DouyinChannel['listConversations']>[0]) => avatarRef.listConversations(i),
    readMessages: (i: Parameters<DouyinChannel['readMessages']>[0]) => avatarRef.readMessages(i),
    listNotifications: (i?: Parameters<DouyinChannel['listNotifications']>[0]) => avatarRef.listNotifications(i),
    openConversation: (id: string) => avatarRef.openConversation(id),
    send: (o: Parameters<DouyinChannel['send']>[0], op: string) => avatarRef.send(o, op),
    subscribe: (h: (e: ChannelEvent) => void) => avatarRef.subscribe(h),
  } as DouyinChannel

  const actorRef: { surface: 'dm' | 'group' | 'comment'; contactUid?: string; groupId?: string } = { surface: 'dm' }

  const tools = createAgentTools({
    channel: avatarProxy,
    memory,
    getConfig: () => config,
    actor: () => actorRef,
    now: opts.now,
  })

  const setAgent = (agent: AgentRunner) => {
    if (!agent.available) return
    const mediaDir = join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'frames')
    const runner = createProcessRunner({
      command: config.media.ffmpegPath || 'ffmpeg',
      timeoutMs: 60_000,
    })
    const compose = createComposer({
      agent,
      buildInjection: (event) =>
        buildPrompt({
          text: event.text,
          surface: event.type === 'dm.received' ? 'dm' : event.type.startsWith('group.') ? 'group' : 'comment',
          contactUid: event.actorId,
          groupId: event.groupId,
          isOwnerContact: event.actorRelation === 'owner',
        }),
      channel: avatarProxy,
      tools,
      cache: videoCache,
      // ASR 未注入转写函数时，音频一律标「不可用」，不让模型编
      audio: { runner, dir: mediaDir },
      framesDir: mediaDir,
      now: opts.now,
      onNote: (n) =>
        logAudit(db, {
          stage: 'reply',
          eventId: n.eventId,
          decision: 'note',
          reason: `${n.stage}:${n.reason}`,
          at: opts.now?.() ?? Date.now(),
        }),
    })
    pipeline.setCompose(async (event, cfg) => {
      Object.assign(actorRef, actorOf(event))
      return compose(event, cfg)
    })
  }

  const useChannels = (next: { owner?: DouyinChannel; avatar?: DouyinChannel }) => {
    if (next.owner) {
      ownerRef = next.owner
      ;(pipeline as unknown as { deps: { owner?: DouyinChannel } }).deps.owner = next.owner
    }
    if (next.avatar) {
      avatarRef = next.avatar
      ;(pipeline as unknown as { deps: { avatar: DouyinChannel } }).deps.avatar = next.avatar
    }
    // 总线持有通道引用，必须重建，否则 Watcher 还盯着旧（Mock）通道
    busRef.stop()
    busRef = new WatcherBus({
      pipeline,
      owner: ownerRef,
      avatar: avatarRef,
      ctx: { ownerUid: config.accounts.owner.uid, avatarUid: config.accounts.avatar.uid },
      watchWorks: () => (config.features.creatorWatch.enabled ? config.works.filter((w) => w.watch !== false).map((w) => w.id) : []),
      cursors,
      onGroupMembers: groupMembers,
      now: opts.now,
    })
  }

  return {
    config,
    db,
    pipeline,
    useChannels,
    setAgent,
    setBoot: (b: BootstrapResult) => {
      runtimeBoot = b
      capabilitiesRef = b.capabilities
      if (b.owner.kind === 'real' || b.owner.kind === 'mock') useChannels({ owner: b.owner.channel })
      if (b.avatar.kind === 'real' || b.avatar.kind === 'mock') useChannels({ avatar: b.avatar.channel })
    },
    get boot() {
      return runtimeBoot
    },
    get bus() {
      return busRef
    },
    owner,
    avatar,
    persona,
    memory,
    relationship,
    mood,
    videoCache,
    profile,
    routes,
    buildPrompt,
    rememberFrom,
    dispose: () => {
      bus.stop()
      // 抽帧产物不清理会吃满磁盘；只删 24h 前的图片
      try {
        cleanupFrames(join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'frames'))
      } catch {
        /* 目录不存在就跳过 */
      }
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
 *
 * 生产模式（默认）：
 *   - 必须提供两个 CDP 端点，否则**通道不可用**并把原因写进能力清单；
 *   - **不会**静默退回 Mock；
 *   - Agent 走 DSH 原生服务，缺失则任务停在 awaiting_agent，不伪造回复。
 * 开发/测试：`DYBO_MODE=development|test` 且 `channel.mock.enabled` 才允许 Mock。
 */
export function apply(ctx: PluginCtx): (() => void) | undefined {
  const dshHome = ctx.dshHome ?? process.env.DSH_HOME ?? process.cwd()
  const mode = (process.env.DYBO_MODE ?? 'production') as 'production' | 'development' | 'test'
  const runtime = createRuntime({ dshHome })

  ctx.systemPrompt?.variable('aurabot_douyin_persona', () => {
    const active = runtime.persona.active()
    return active ? buildPersonaPrompt(active) : runtime.config.accounts.avatar.nickname || '抖音分身'
  })

  for (const route of toServerRoutes(runtime.routes)) {
    try {
      ctx.webServer?.register({ path: route.path, method: route.method, handler: route.handler })
    } catch (e) {
      ctx.logger?.warn?.(`[dsh-aurabot-douyin] 注册路由失败 ${route.path}: ${(e as Error).message}`)
    }
  }

  // 异步装配真实通道与 Agent；失败不降级到 Mock，只记录阻塞原因
  void (async () => {
    const boot = await bootstrapChannels({
      config: runtime.config,
      mode,
      endpoints: {
        owner: process.env.DOUYIN_OWNER_CDP,
        avatar: process.env.DOUYIN_AVATAR_CDP,
      },
      host: ctx as unknown as AgentHostCtx,
    })
    runtime.setBoot(boot)
    // 恢复中断的任务并真正执行（幂等靠 op:<taskId> 的发送记录兜底）
    void runtime.pipeline.resumeAndRun().then((r) => {
      if (r.executed) ctx.logger?.info?.(`[dsh-aurabot-douyin] 恢复执行 ${r.executed} 个中断任务`)
    })

    if (boot.blockers.length) {
      for (const b of boot.blockers) ctx.logger?.warn?.(`[dsh-aurabot-douyin] 通道阻塞：${b}`)
    }
    if (boot.agent.available) {
      // 真正接进编排：不接这一步，任务只会停在 awaiting_agent
      runtime.setAgent(boot.agent)
      ctx.logger?.info?.('[dsh-aurabot-douyin] Agent Loop 已接入编排')
    } else {
      ctx.logger?.warn?.(`[dsh-aurabot-douyin] Agent 不可用：${boot.agent.reason ?? 'unknown'}（任务将停在 awaiting_agent）`)
    }

    const anyReal = boot.owner.kind === 'real' || boot.avatar.kind === 'real'
    if (!anyReal && mode === 'production') {
      ctx.logger?.error?.('[dsh-aurabot-douyin] 生产模式没有可用通道，已停止自动回复（不降级 Mock）')
      return
    }
    runtime.bus.start(Math.max(60_000, runtime.config.features.creatorWatch.pollingIntervalSeconds * 1000))
    ctx.logger?.info?.('[dsh-aurabot-douyin] Watcher 已启动')
  })().catch((e) => ctx.logger?.error?.(`[dsh-aurabot-douyin] 装配失败：${(e as Error).message}`))

  const disposer = () => runtime.dispose()
  ctx.effect?.(() => disposer, 'dsh-aurabot-douyin: 生命周期')
  return disposer
}

export { attachBrowser } from './runtime/attach.ts'
