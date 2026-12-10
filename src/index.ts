import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DouyinConfig } from './config/schema.ts'
import { loadConfig, saveConfig } from './config/load.ts'
import { createMockChannel } from './channel/mock-adapter.ts'
import type { DouyinChannel } from './channel/contract.ts'
import type { ChannelEvent } from './types.ts'
import { openDb, type Db } from './store/db.ts'
import {
  createCursorStore,
  deleteDshSession,
  getDshSession,
  getEvent,
  listRecentConversationTurns,
  logAudit,
  upsertDshSession,
  upsertGroupMember,
} from './store/repos.ts'
import { Pipeline } from './runtime/pipeline.ts'
import { Scheduler } from './runtime/scheduler.ts'
import { WatcherBus } from './runtime/watchers.ts'
import { createPersonaStore, buildPersonaPrompt } from './agent/persona.ts'
import { createMemoryStore, readableScopes, writeScope } from './agent/memory.ts'
import { createMoodStore, createRelationshipStore } from './agent/relationship.ts'
import { extractCandidates, worthRemembering } from './agent/extract.ts'
import { createProfileStore } from './agent/profile.ts'
import { buildInjection } from './agent/context.ts'
import { createVideoCache } from './media/content.ts'
import { createDshSpeechTranscriber, type DshSpeechToTextLike, type TranscribeFn } from './media/audio.ts'
import { cleanupFrames } from './media/frames.ts'
import { createProcessRunner } from './media/runner.ts'
import { createRoutes, toServerRoutes, type Route } from './web/routes.ts'
import { bootstrapChannels, type BootstrapResult } from './runtime/bootstrap.ts'
import type { AgentHostCtx, AgentRunner } from './agent/dsh-agent.ts'
import { analyzeStickerWithVision, createComposer } from './agent/composer.ts'
import { createAgentTools, actorOf } from './agent/tools.ts'
import { createStickerStore, type StickerStore } from './agent/stickers.ts'
import type { CapabilityEntry } from './capability/registry.ts'

export const name = 'dsh-aurabot-douyin'
// 仅声明 7 个核心必需服务以兼容精简宿主（如 CI dsh-smoke.mjs）；
// workspaceRegistry / attachments / sessionController / speechToText 统一通过 ctx.get() 按需获取。
export const inject = [
  'agents',
  'agentLoop',
  'sessions',
  'systemPrompt',
  'tools',
  'llm',
  'webServer',
]

/** DSH 传给插件的 ctx（只声明用到的部分，便于脱离宿主测试） */
export interface PluginCtx {
  effect?: (fn: () => () => void | Promise<void>, label?: string) => void
  on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | void
  webServer?: { register: (route: ReturnType<typeof toServerRoutes>[number]) => () => void }
  systemPrompt?: { variable: (n: string, fn: (...args: unknown[]) => string) => () => void }
  logger?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void }
  dshHome?: string
  inject?: (services: string[], setup: (ctx: PluginCtx) => () => void) => unknown
  get?: (name: string) => unknown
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
  stickers: StickerStore
  routes: Route[]
  /** 把真实通道换进运行时（bootstrap 成功后调用） */
  useChannels: (next: { owner?: DouyinChannel; avatar?: DouyinChannel }) => void
  /** 把 DSH Agent 接进编排（bootstrap 成功后调用）；不可用时不接，任务停在 awaiting_agent */
  setAgent: (agent: AgentRunner) => void
  /** 记录装配结果：换通道并更新能力清单；start() 负责恢复任务与启动轮询 */
  setBoot: (boot: BootstrapResult) => void
  /** 装配结果（未完成时为 undefined） */
  readonly boot?: BootstrapResult
  buildPrompt: (input: { text?: string; surface?: 'dm' | 'group' | 'comment' | 'owner'; contactUid?: string; groupId?: string; isOwnerContact?: boolean }) => string
  /** 抽取并写入长期记忆；返回写入条数 */
  rememberFrom: (input: { text: string; surface: 'dm' | 'group' | 'comment' | 'owner'; contactUid?: string; groupId?: string; importance?: number }) => number
  /** 通道 → Agent → 恢复 → Watcher；只启动一次 */
  start: (boot: Promise<BootstrapResult>) => Promise<void>
  readonly disposed: boolean
  /** 立即停止接收新任务，等待在途工作结束后关闭数据库 */
  dispose: () => Promise<void>
}

export interface CreateRuntimeOptions {
  dshHome: string
  configPath?: string
  config?: DouyinConfig
  avatar?: DouyinChannel
  owner?: DouyinChannel
  compose?: ConstructorParameters<typeof Pipeline>[0]['compose']
  transcribe?: TranscribeFn
  /** 启用实时推送连发防抖（默认在真实插件挂载时开启，单测传 0 保持同步） */
  enableMergeDebounce?: boolean
  now?: () => number
}

export function createRuntime(opts: CreateRuntimeOptions): Runtime {
  let disposed = false
  let disposal: Promise<void> | undefined
  let startup: Promise<void> | undefined
  let retryTimer: ReturnType<typeof setInterval> | undefined
  const abort = new AbortController()
  const retiredBuses: WatcherBus[] = []
  const closedChannels = new Set<unknown>()
  const closingChannels = new Set<Promise<unknown>>()
  const closeBoot = (boot?: BootstrapResult) => {
    for (const state of [boot?.owner, boot?.avatar]) {
      if (state?.kind !== 'real' || closedChannels.has(state.channel)) continue
      closedChannels.add(state.channel)
      try {
        const result = state.close()
        if (result && typeof result.then === 'function') {
          const closing = Promise.resolve(result).catch(() => undefined).finally(() => closingChannels.delete(closing))
          closingChannels.add(closing)
        }
      } catch { /* continue closing other resources */ }
    }
  }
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
  const stickers = createStickerStore({
    dir: join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'stickers'),
    now: opts.now,
  })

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
    stickers,
    signal: abort.signal,
    now: opts.now,
    onTurnComplete: async ({ event, replied }) => {
      if (!config.memory.enabled || !config.memory.automaticExtraction) return
      const contactUid = event.actorId
      const surface = event.type === 'dm.received' ? 'dm' : event.type.startsWith('group.') ? 'group' : 'comment'
      // 只从对方发来的原话（event.text）抽取用户事实/偏好，绝不把机器人自己的自我介绍记成用户事实
      const incomingText = (event.text ?? '').trim()
      const candidates = incomingText ? extractCandidates(incomingText).filter(worthRemembering) : []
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

  const pollError = (watcher: string, error: unknown) => {
    logAudit(db, { stage: 'normalize', decision: 'poll_failed', reason: watcher,
      detail: { error: String(error instanceof Error ? error.message : error).slice(0, 500) }, at: opts.now?.() ?? Date.now() })
  }
  const cursors = createCursorStore(db, opts.now)
  const groupMembers = (groupId: string, members: Array<{ uid: string; name?: string }>) => {
    for (const m of members) upsertGroupMember(db, groupId, m.uid, 'member', m.name, opts.now?.())
  }
  const bus = new WatcherBus({
    pipeline,
    owner,
    avatar,
    ctx: {
      ownerUid: config.accounts.owner.uid,
      avatarUid: config.accounts.avatar.uid,
      avatarNickname: config.accounts.avatar.nickname,
    },
    watchWorks: () =>
      config.features.creatorWatch.enabled
        ? config.works.filter((w) => w.watch !== false).map((w) => w.id)
        : [],
    creatorConfig: () => config.features.creatorWatch,
    cursors,
    onGroupMembers: groupMembers,
    onPollError: pollError,
    mergeWindowMs: opts.enableMergeDebounce ? () => config.features.privateMessage.mergeWindowMs : undefined,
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
  let activeAgent: AgentRunner | undefined

  const routes = createRoutes({
    getChannels: () => ({ owner: ownerRef, avatar: avatarRef }),
    draftEvent: async (id) => {
      const event = getEvent(db, id)
      if (!event) return { status: 'blocked', reason: 'event_not_found' }
      return pipeline.ingest(event)
    },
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
    spiderEndpoint: () => process.env.DOUYIN_SPIDER_ENDPOINT || undefined,
    activeBackend: () => process.env.DYBO_BROWSER_BACKEND || 'upstream',
    syncBrowserToSpider: async (role) => {
      const spiderBase = (process.env.DOUYIN_SPIDER_ENDPOINT || '').trim().replace(/\/+$/, '')
      if (!spiderBase) return { ok: false, status: 503, body: { ok: false, error: '未配置 DOUYIN_SPIDER_ENDPOINT' } }
      const cdpRaw = (role === 'owner' ? process.env.DOUYIN_OWNER_CDP : process.env.DOUYIN_AVATAR_CDP) || ''
      if (!cdpRaw) return { ok: false, status: 400, body: { ok: false, error: `未配置 ${role} 浏览器 CDP 地址` } }
      const { lookup } = await import('node:dns/promises')
      const { chromium } = await import('playwright-core')
      const parsed = new URL(cdpRaw)
      const { address } = await lookup(parsed.hostname)
      const cdpIpUrl = `${parsed.protocol}//${address}:${parsed.port || '9222'}`
      const browser = await chromium.connectOverCDP(cdpIpUrl, { timeout: 12_000 })
      try {
        const ctx = browser.contexts()[0]
        if (!ctx) return { ok: false, status: 502, body: { ok: false, error: `${role} 浏览器无默认上下文` } }
        const rawCookies = await ctx.cookies('https://www.douyin.com')
        const cookies = rawCookies.map((c) => `${c.name}=${c.value}`).join('; ')
        if (!cookies || !rawCookies.some((c) => c.name === 'sessionid')) {
          return { ok: false, status: 401, body: { ok: false, error: `${role} 浏览器尚未登录抖音（缺少 sessionid）` } }
        }
        const page = ctx.pages().find((p) => p.url().includes('douyin.com')) || ctx.pages()[0]
        const sdk = page
          ? await page.evaluate(() => ({
              webProtect: localStorage.getItem('security-sdk/s_sdk_sign_data_key/web_protect') || '',
              cryptSdk: localStorage.getItem('security-sdk/s_sdk_crypt_sdk') || '',
              xmst: localStorage.getItem('xmst') || '',
            }))
          : { webProtect: '', cryptSdk: '', xmst: '' }
        const res = await fetch(`${spiderBase}/auth/import`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            role,
            cookies,
            webProtect: sdk.webProtect,
            cryptSdk: sdk.cryptSdk,
            xmst: sdk.xmst,
            source: 'browser-sync',
          }),
        })
        const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
        return { ok: res.ok && json.ok === true, status: res.status, body: json }
      } finally {
        await browser.close().catch(() => {})
      }
    },
    sendDraft: (id) => pipeline.sendDraft(id),
    stickers,
    analyzeSticker: async (md5: string) => {
      const hit = stickers.list().find((s) => s.md5 === md5)
      if (!hit) return { ok: false, error: '表情包不存在' }
      if (!activeAgent?.available) return { ok: false, error: 'AI 代理未就绪' }
      const b64 = stickers.readBase64(hit)
      if (!b64) return { ok: false, error: '表情包文件缺失' }
      const mediaDir = join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'frames')
      const runner = createProcessRunner({ command: config.media.ffmpegPath || 'ffmpeg', timeoutMs: 30_000 })
      const parsed = await analyzeStickerWithVision({
        agent: activeAgent,
        data: Buffer.from(b64, 'base64'),
        mime: hit.mime || 'image/png',
        name: hit.name,
        frameRunner: runner,
        framesDir: mediaDir,
        visionModel: config.media.visionModel || undefined,
        signal: abort.signal,
      })
      if (!parsed) return { ok: false, error: 'AI 识图未返回有效标签或描述' }
      const updated = stickers.updateMeta(hit.md5, {
        tags: parsed.tags.length ? parsed.tags : undefined,
        desc: parsed.desc,
        name: hit.name === '表情' && parsed.name ? parsed.name : undefined,
      })
      return { ok: true, item: updated }
    },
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
    get upstream() { return avatarRef.upstream },
    get backend() { return avatarRef.backend },
    status: () => avatarRef.status(),
    listComments: (i: Parameters<DouyinChannel['listComments']>[0]) => avatarRef.listComments(i),
    readThread: (i: Parameters<DouyinChannel['readThread']>[0]) => avatarRef.readThread(i),
    get getCommentContext() {
      return avatarRef.getCommentContext
        ? (i: Parameters<NonNullable<DouyinChannel['getCommentContext']>>[0]) => avatarRef.getCommentContext!(i)
        : undefined
    },
    get downloadWorkMedia() {
      return avatarRef.downloadWorkMedia
        ? (i: Parameters<NonNullable<DouyinChannel['downloadWorkMedia']>>[0]) => avatarRef.downloadWorkMedia!(i)
        : undefined
    },
    getWork: (i: Parameters<DouyinChannel['getWork']>[0]) => avatarRef.getWork(i),
    get getUserProfile() {
      return avatarRef.getUserProfile
        ? (i: Parameters<NonNullable<DouyinChannel['getUserProfile']>>[0]) => avatarRef.getUserProfile!(i)
        : undefined
    },
    listUserWorks: (i?: Parameters<NonNullable<DouyinChannel['listUserWorks']>>[0]) =>
      avatarRef.listUserWorks ? avatarRef.listUserWorks(i) : Promise.resolve([]),
    get listSelfLikes() {
      return avatarRef.listSelfLikes
        ? (i?: Parameters<NonNullable<DouyinChannel['listSelfLikes']>>[0]) => avatarRef.listSelfLikes!(i)
        : undefined
    },
    get listMutualFriends() {
      return avatarRef.listMutualFriends
        ? (i?: Parameters<NonNullable<DouyinChannel['listMutualFriends']>>[0]) => avatarRef.listMutualFriends!(i)
        : undefined
    },
    fetchMedia: (i: Parameters<DouyinChannel['fetchMedia']>[0]) => avatarRef.fetchMedia(i),
    fetchAttachmentBytes: (i: Parameters<NonNullable<DouyinChannel['fetchAttachmentBytes']>>[0]) =>
      avatarRef.fetchAttachmentBytes
        ? avatarRef.fetchAttachmentBytes(i)
        : Promise.resolve({ ok: false as const, reason: '当前通道不支持附件下载' }),
    extractFrames: (i: Parameters<DouyinChannel['extractFrames']>[0]) => avatarRef.extractFrames(i),
    get extractAudioFile() {
      return avatarRef.extractAudioFile
        ? (i: Parameters<NonNullable<DouyinChannel['extractAudioFile']>>[0]) => avatarRef.extractAudioFile!(i)
        : undefined
    },
    listConversations: (i?: Parameters<DouyinChannel['listConversations']>[0]) => avatarRef.listConversations(i),
    readMessages: (i: Parameters<DouyinChannel['readMessages']>[0]) => avatarRef.readMessages(i),
    listNotifications: (i?: Parameters<DouyinChannel['listNotifications']>[0]) => avatarRef.listNotifications(i),
    openConversation: (id: string) => avatarRef.openConversation(id),
    send: (o: Parameters<DouyinChannel['send']>[0], op: string) => avatarRef.send(o, op),
    subscribe: (h: (e: ChannelEvent) => void) => avatarRef.subscribe(h),
  } as DouyinChannel

  const ownerReadOnlyProxy: Pick<DouyinChannel, 'role' | 'readOnly' | 'listSelfLikes'> = {
    role: 'owner',
    readOnly: true,
    get listSelfLikes() {
      return ownerRef.listSelfLikes
        ? (i?: Parameters<NonNullable<DouyinChannel['listSelfLikes']>>[0]) => ownerRef.listSelfLikes!(i)
        : undefined
    },
  }

  const setAgent = (agent: AgentRunner) => {
    if (disposed || !agent.available) return
    activeAgent = agent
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
      recentHistory: async (event, limit) => {
        const surface = event.type === 'dm.received' ? 'dm' : event.type.startsWith('group.') ? 'group' : undefined
        if (!surface) return []
        const local = listRecentConversationTurns(db, {
          surface,
          conversationId: event.conversationId,
          groupId: event.groupId,
          excludeEventId: event.id,
          limit,
        })
        if (local.length >= limit) return local
        const targetId = surface === 'dm' ? event.conversationId : event.groupId
        if (!targetId) return local
        try {
          const msgs = await avatarProxy.readMessages({ conversationId: targetId, limit })
          const seen = new Set(local.map((t) => `${t.role}:${t.text.trim()}`))
          const merged = [...local]
          for (const m of msgs) {
            const text = (m.text || '').trim()
            if (!text || (event.seq && m.seq === event.seq)) continue
            const isSelf = Boolean(m.senderId && config.accounts.avatar.uid && m.senderId === config.accounts.avatar.uid)
            const role = isSelf ? 'assistant' : 'user'
            if (seen.has(`${role}:${text}`)) continue
            seen.add(`${role}:${text}`)
            merged.push({
              role,
              speaker: isSelf ? '我(AI分身)' : (m.senderName || m.senderId || '对方'),
              text,
              at: m.at ?? 0,
            })
          }
          return merged.sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).slice(-limit)
        } catch {
          return local
        }
      },
      tools: (event) => {
        const actor = Object.freeze(actorOf(event))
        const target =
          event.type === 'dm.received' && event.conversationId
            ? ({ kind: 'dm', conversationId: event.conversationId } as const)
            : (event.type === 'group.received' || event.type === 'group.mention') && event.groupId
              ? ({ kind: 'group', groupId: event.groupId } as const)
              : undefined
        return createAgentTools({
          channel: avatarProxy,
          ownerChannel: ownerReadOnlyProxy,
          memory,
          persona,
          stickers,
          audio: { runner, transcribe: opts.transcribe, dir: mediaDir },
          target: () => target,
          allowedMediaRoots: () => [
            mediaDir,
            join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'workspace'),
            join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'stickers'),
            '/data/media',
          ],
          getConfig: () => config,
          actor: () => actor,
          now: opts.now,
        })
      },
      stickers,
      memory,
      resolveContactName: (uid: string) => {
        try {
          const row = db.prepare('SELECT note FROM contacts WHERE uid = ?').get(uid) as { note?: string | null } | undefined
          return (row?.note ?? '').trim() || undefined
        } catch {
          return undefined
        }
      },
      signal: abort.signal,
      cache: videoCache,
      // 优先走 DSH 原生 speechToText（SenseVoice），未就绪时明确标不可用，不让模型编
      audio: { runner, transcribe: opts.transcribe, dir: mediaDir },
      framesDir: mediaDir,
      now: opts.now,
      onNote: (n) =>
        !disposed && logAudit(db, {
          stage: 'reply',
          eventId: n.eventId,
          decision: 'note',
          reason: `${n.stage}:${n.reason}`,
          at: opts.now?.() ?? Date.now(),
        }),
    })
    pipeline.setCompose(compose)
  }

  const useChannels = (next: { owner?: DouyinChannel; avatar?: DouyinChannel }) => {
    if (disposed) return
    pipeline.useChannels(next)
    if (next.owner) {
      ownerRef = next.owner
    }
    if (next.avatar) {
      avatarRef = next.avatar
    }
    // 总线持有通道引用，必须重建，否则 Watcher 还盯着旧（Mock）通道
    busRef.stop()
    retiredBuses.push(busRef)
    busRef = new WatcherBus({
      pipeline,
      owner: ownerRef,
      avatar: avatarRef,
      ctx: {
      ownerUid: config.accounts.owner.uid,
      avatarUid: config.accounts.avatar.uid,
      avatarNickname: config.accounts.avatar.nickname,
    },
      watchWorks: () => (config.features.creatorWatch.enabled ? config.works.filter((w) => w.watch !== false).map((w) => w.id) : []),
      creatorConfig: () => config.features.creatorWatch,
      cursors,
      onGroupMembers: groupMembers,
      onPollError: pollError,
      mergeWindowMs: opts.enableMergeDebounce ? () => config.features.privateMessage.mergeWindowMs : undefined,
      now: opts.now,
    })
  }

  const setBoot = (b: BootstrapResult) => {
    if (disposed) { closeBoot(b); return }
    if (runtimeBoot && runtimeBoot !== b) closeBoot(runtimeBoot)
    runtimeBoot = b
    capabilitiesRef = b.capabilities
    useChannels({
      owner: b.owner.kind === 'unavailable' ? undefined : b.owner.channel,
      avatar: b.avatar.kind === 'unavailable' ? undefined : b.avatar.channel,
    })
  }

  return {
    config,
    db,
    pipeline,
    useChannels,
    setAgent,
    setBoot,
    get disposed() { return disposed },
    start: (boot) => {
      if (startup) {
        void boot.then((b) => { if (b !== runtimeBoot) closeBoot(b) }, () => undefined)
        return startup
      }
      startup = (async () => {
        const b = await boot
        if (disposed) { closeBoot(b); await Promise.allSettled([...closingChannels]); return }
        setBoot(b)
        if (b.agent.available) setAgent(b.agent)
        if (b.avatar.kind !== 'unavailable') {
          await pipeline.resumeAndRun()
          await pipeline.processDueRetries()
        } else {
          pipeline.resume()
        }
        if (!disposed && b.avatar.kind !== 'unavailable' && !retryTimer) {
          retryTimer = setInterval(() => {
            if (!disposed) void pipeline.processDueRetries()
          }, 15_000)
          retryTimer.unref?.()
        }
        if (!disposed && (b.owner.kind !== 'unavailable' || b.avatar.kind !== 'unavailable')) {
          const passiveHookOn = process.env.DYBO_PASSIVE_HOOK !== '0'
          const creatorPollMs = Math.max(30_000, config.features.creatorWatch.pollingIntervalSeconds * 1000)
          const notifyPollMs = Math.min(creatorPollMs, 30_000)
          busRef.start(creatorPollMs, {
            // 被动内存监听开启时私信/群聊由 ChatStoreObserver/Spider WS 毫秒级推送，60s 仅做兜底对账
            chatPollIntervalMs: passiveHookOn ? 60_000 : 15_000,
            // 通知（评论/@/回复评论）单独 30s 轻量轮询，不被作品评论扫描周期拖慢
            notifyPollIntervalMs: notifyPollMs,
          })
        }
      })()
      return startup
    },
    get boot() {
      return runtimeBoot
    },
    get bus() {
      return busRef
    },
    get owner() { return ownerRef },
    get avatar() { return avatarRef },
    persona,
    memory,
    relationship,
    mood,
    videoCache,
    profile,
    stickers,
    routes,
    buildPrompt,
    rememberFrom,
    dispose: () => {
      if (disposal) return disposal
      disposed = true
      if (retryTimer) { clearInterval(retryTimer); retryTimer = undefined }
      abort.abort(new Error('E_RUNTIME_DISPOSED'))
      pipeline.stop()
      const buses = [...retiredBuses, busRef]
      for (const current of buses) current.stop()
      closeBoot(runtimeBoot)
      const finish = () => {
        try { cleanupFrames(join(opts.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'frames')) } catch { /* absent */ }
        db.close()
      }
      if (!pipeline.busy && !buses.some((current) => current.busy) && closingChannels.size === 0) {
        finish()
        disposal = Promise.resolve()
      } else {
        disposal = Promise.all([pipeline.whenIdle(), ...buses.map((current) => current.whenIdle()), ...closingChannels]).then(finish)
      }
      return disposal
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
export function apply(ctx: PluginCtx): () => Promise<void> {
  const dshHome = process.env.DSH_HOME ?? (Object.hasOwn(ctx, 'dshHome') ? ctx.dshHome : undefined) ?? process.cwd()
  const mode = (process.env.DYBO_MODE ?? 'production') as 'production' | 'development' | 'test'
  // Cordis 对未在 inject 中声明的可选服务禁止直接属性访问，必须统一经 ctx.get(key) 读取
  const getOpt = <T>(key: string): T | undefined => {
    if (typeof ctx.get === 'function') {
      try {
        return ctx.get(key) as T | undefined
      } catch {
        return undefined
      }
    }
    return ctx[key] as T | undefined
  }
  const transcribe = createDshSpeechTranscriber(() => getOpt<DshSpeechToTextLike>('speechToText'))
  const runtime = createRuntime({ dshHome, transcribe, enableMergeDebounce: mode === 'production' })
  // 对齐 AuraBot：首次启动时自动种入自然聊天型默认人格，避免裸奔出机械客服腔
  runtime.persona.ensureDefault()

  let attachments: AgentHostCtx['attachments'] = getOpt<AgentHostCtx['attachments']>('attachments')
  if (!attachments && ctx.inject) {
    ctx.inject(['attachments'], (child) => {
      attachments = child.attachments as AgentHostCtx['attachments']
      return () => { attachments = undefined }
    })
  }
  const host: AgentHostCtx = {
    agents: (getOpt<AgentHostCtx['agents']>('agents') ?? ctx.agents) as AgentHostCtx['agents'],
    llm: (getOpt<AgentHostCtx['llm']>('llm') ?? ctx.llm) as AgentHostCtx['llm'],
    workspaceRegistry: getOpt<AgentHostCtx['workspaceRegistry']>('workspaceRegistry'),
    get sessionController() {
      return getOpt<AgentHostCtx['sessionController']>('sessionController')
    },
    get attachments() {
      return attachments ?? getOpt<AgentHostCtx['attachments']>('attachments')
    },
    dshHome,
    get: typeof ctx.get === 'function' ? (k: string) => getOpt(k) : undefined,
  }
  const workspaceDir = join(dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'workspace')
  const sessionStore = {
    get: (sessionKey: string) => getDshSession(runtime.db, sessionKey),
    upsert: (input: { sessionKey: string; dshSessionId: string; workspaceId: string; title: string; surface: string }) =>
      upsertDshSession(runtime.db, input),
    delete: (sessionKey: string) => deleteDshSession(runtime.db, sessionKey),
  }
  const disposers: Array<() => void> = []
  let disposal: Promise<void> | undefined
  const disposer = () => {
    if (disposal) return disposal
    for (const off of disposers.splice(0).reverse()) {
      try { off() } catch (e) { ctx.logger?.warn?.(`[dsh-aurabot-douyin] 清理失败：${String(e)}`) }
    }
    disposal = runtime.dispose()
    return disposal
  }
  try {
    const off = ctx.systemPrompt?.variable('aurabot_douyin_persona', () => {
      const active = runtime.persona.active()
      return active ? buildPersonaPrompt(active) : runtime.config.accounts.avatar.nickname || '抖音分身'
    })
    if (off) disposers.push(off)
    for (const route of toServerRoutes(runtime.routes)) {
      const unregister = ctx.webServer?.register(route)
      if (unregister) disposers.push(unregister)
    }
    ctx.effect?.(() => disposer, 'dsh-aurabot-douyin: 生命周期')
  } catch (e) {
    void disposer()
    throw e
  }

  void runtime.start(bootstrapChannels({
    config: runtime.config,
    mode,
    endpoints: { owner: process.env.DOUYIN_OWNER_CDP, avatar: process.env.DOUYIN_AVATAR_CDP },
    framesDir: join(dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'frames'),
    workspaceDir,
    sessionStore,
    host,
  })).then(() => {
    if (runtime.disposed) return
    for (const blocker of runtime.boot?.blockers ?? []) ctx.logger?.warn?.(`[dsh-aurabot-douyin] 通道阻塞：${blocker}`)
    if (!runtime.boot?.agent.available) ctx.logger?.warn?.(`[dsh-aurabot-douyin] Agent 不可用：${runtime.boot?.agent.reason}`)
  }).catch((e) => {
    ctx.logger?.error?.(`[dsh-aurabot-douyin] 装配失败：${(e as Error).message}`)
    void disposer()
  })
  return disposer
}

export { attachBrowser } from './runtime/attach.ts'
