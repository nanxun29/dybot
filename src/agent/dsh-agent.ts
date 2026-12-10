import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { DshSessionRow } from '../store/repos.ts'

/**
 * DSH 原生 Agent 适配层（对齐 AuraBot 持久会话模式）。
 *
 * 1. 当宿主提供 `workspaceRegistry` + `sessionController` 时，在「抖音分身 · Douyin」持久工作区下
 *    为每个抖音私信/群聊/作品评论维护固定 DSH 会话（侧栏可见、可点开复盘、主人可直接插话）；
 * 2. 模型选择优先使用显式参数 → DSH 宿主默认模型（agentDefaultModel）→ 环境变量兜底；
 * 3. 图片入站前通过 `llm.resolveModelInfo()` 探测 `inputModalities`，纯文本模型自动安全降级；
 * 4. 当宿主仅提供低阶 `agents.create`（如单测或无 GUI 宿主）时，自动回退一次性会话，保持向后兼容。
 */
export interface AgentTurnInput {
  sessionKey: string
  /** 显示在 DSH 侧栏的会话标题（如「抖音私聊 · 南浔」「抖音评论 · 作品 xxx」） */
  sessionTitle?: string
  surface?: 'dm' | 'group' | 'comment'
  systemPrompt: string
  userText: string
  /** 图片块（Base64）走原生多模态，不塞进文本 */
  images?: Array<{ mediaType: string; data: string }>
  /** 交给宿主 Agent Loop 的工具（不由我们实现循环） */
  tools?: Array<{
    name: string
    description: string
    inputSchema: Record<string, unknown>
    handler: (input: Record<string, unknown>) => Promise<unknown>
  }>
  /** 允许保留的宿主内置安全工具白名单（如 ['web_search', 'web_fetch']）；其余高危工具一律屏蔽 */
  allowHostTools?: string[]
  /** 后台一次性辅助任务（如表情包 AI 识图打标）：不进入用户侧栏会话，结束后清理临时目录 */
  ephemeral?: boolean
  signal?: AbortSignal
  model?: string
}

export interface AgentTurnResult {
  text: string
  sessionId?: string
  steps?: number
  /** 宿主是否真的收到了工具定义（宿主忽略时这里为 false，能力清单据此降级） */
  toolsPassed?: boolean
}

export interface AgentRunner {
  readonly available: boolean
  readonly reason?: string
  /** 最近一次调用是否成功把工具交给宿主（用于能力判定，不用于业务） */
  readonly lastToolsPassed?: boolean
  /** 当前是否启用了 DSH 侧栏持久会话模式 */
  readonly persistentSessions?: boolean
  run(input: AgentTurnInput): Promise<AgentTurnResult>
}

/** Structural seam for the current DSH registry (verified against rc.5 / 0.2.3 source). */
export interface NativeScope {
  systemPrompt: {
    section(section: { name: string; order: number; text: string; complete?: boolean }): () => void
    suppressRuntimeContext(): () => void
  }
  tools: {
    restrict(filter: { allow?: string[]; deny?: string[] }): () => void
    register(definition: {
      name: string
      description: string
      parameters: Record<string, unknown>
      output: { schema: Record<string, unknown>; render: (args: unknown, value: unknown) => unknown[] }
      execute: (args: unknown) => Promise<unknown>
    }): () => void
  }
}

export interface NativeAgentLike {
  id: string
  followup(message: { id: string; role: 'user'; source: { kind: 'user' }; content: unknown[] }): void
  whenIdle(): Promise<void>
  cancel(cause: { kind: 'disposed' }): void
  ctx?: NativeScope
  session: {
    id?: string
    events?: Array<{ type: string; data: Record<string, unknown> }>
    readEvents?: () => Promise<Array<{ type: string; data: Record<string, unknown> }>>
  }
}

export interface NativeHandle {
  agent: NativeAgentLike
  dispose(): Promise<void>
}

export interface NativeCreateOptions {
  sessionId: string
  agentOptions: { provider: string; model: string }
  signal?: AbortSignal
  setup: (scope: NativeScope) => void
}

export interface WorkspaceRegistryLike {
  list(): Array<{ id: string; path: string; title?: string }>
  create(path: string, title?: string): Promise<{ id: string; path: string; title?: string }>
  archivedSessionIds?: readonly string[]
}

export interface SessionControllerLike {
  create(req: { workspaceId: string; agentPreset?: string }): Promise<{ sessionId: string }>
  rename?(req: { sessionId: string; title: string }): Promise<unknown>
  resolveAgent(sessionId: string): Promise<{ agent?: NativeAgentLike; error?: { code?: string; message?: string } }>
  agents?: {
    selectForNextRequest?(agent: NativeAgentLike, sel: { provider: string; model: string }): void
  }
}

export interface DshSessionStore {
  get(sessionKey: string): DshSessionRow | undefined
  upsert(input: { sessionKey: string; dshSessionId: string; workspaceId: string; title: string; surface: string }): void
  delete?(sessionKey: string): number
}

export interface AgentHostCtx {
  agents?: {
    create?: (opts: NativeCreateOptions) => Promise<NativeHandle>
    get?: (id: string) => NativeAgentLike | undefined
    // Older explicitly exposed run API; never infer prompt() compatibility.
    run?: (opts: Record<string, unknown>) => Promise<{ text?: string; output?: string; steps?: number }>
  }
  attachments?: { saveImage(input: { data: Uint8Array; mediaType: string }): Promise<unknown> }
  workspaceRegistry?: WorkspaceRegistryLike
  sessionController?: SessionControllerLike
  llm?: {
    resolveModelInfo?: (provider: string, model: string) => Promise<{ inputModalities?: readonly string[] } | undefined>
  }
  dshHome?: string
  get?: (name: string) => unknown
}

export interface DshAgentOptions {
  provider?: string
  model?: string
  workspaceDir?: string
  workspaceTitle?: string
  sessionStore?: DshSessionStore
}

const DEFAULT_WORKSPACE_TITLE = '抖音分身 · Douyin'

function unavailable(reason: string): AgentRunner {
  return {
    available: false,
    reason,
    run: async () => {
      throw new Error(`E_AGENT_UNAVAILABLE: ${reason}`)
    },
  }
}

function resolveService<T>(ctx: AgentHostCtx | undefined, direct: T | undefined, name: string): T | undefined {
  if (direct !== undefined) return direct
  try {
    return ctx?.get?.(name) as T | undefined
  } catch {
    return undefined
  }
}

function normPath(p: string): string {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase()
}

export function createDshAgentRunner(ctx: AgentHostCtx | undefined, options: DshAgentOptions = {}): AgentRunner {
  const agents = resolveService(ctx, ctx?.agents, 'agents')
  if (!agents) return unavailable('宿主没有注入 agents 服务')
  let lastToolsPassed = false

  if (typeof agents.run === 'function') {
    return {
      available: true,
      get lastToolsPassed() {
        return lastToolsPassed
      },
      async run(input) {
        input.signal?.throwIfAborted()
        const content = input.images?.length
          ? [
              { type: 'text', text: input.userText },
              ...input.images.map((img) => ({
                type: 'image',
                source: { type: 'base64', media_type: img.mediaType, data: img.data },
              })),
            ]
          : input.userText
        const tools = input.tools?.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          execute: t.handler,
        }))
        const out = await agents.run!({
          sessionKey: input.sessionKey,
          systemPrompt: input.systemPrompt,
          content,
          tools,
          signal: input.signal,
        })
        lastToolsPassed = Boolean(tools?.length)
        return { text: String(out.text ?? out.output ?? ''), steps: out.steps, toolsPassed: lastToolsPassed }
      },
    }
  }

  const getWorkspaceRegistry = () => resolveService(ctx, ctx?.workspaceRegistry, 'workspaceRegistry')
  const getSessionController = () => resolveService(ctx, ctx?.sessionController, 'sessionController')
  const getAttachments = () => resolveService(ctx, ctx?.attachments, 'attachments')
  const getLlm = () => resolveService(ctx, ctx?.llm, 'llm')
  const getDefaultModel = (): { provider: string; model: string } | undefined => {
    try {
      const svc = ctx?.get?.('agentDefaultModel') as { currentSelection?: () => { provider?: string; model?: string } | null } | undefined
      const sel = svc?.currentSelection?.()
      if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model }
    } catch {
      /* ignore */
    }
    return undefined
  }

  const resolveModel = (requestedModel?: string): { provider: string; model: string } | undefined => {
    const hostDefault = getDefaultModel()
    const provider = options.provider || hostDefault?.provider
    const model = requestedModel || hostDefault?.model || options.model
    if (provider && model) return { provider, model }
    return undefined
  }

  const visionCache = new Map<string, { at: number; ok: boolean | null }>()
  const canModelSeeImages = async (provider: string, model: string): Promise<boolean | null> => {
    const key = `${provider}::${model}`
    const hit = visionCache.get(key)
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.ok
    let ok: boolean | null = null
    try {
      const info = await getLlm()?.resolveModelInfo?.(provider, model)
      if (Array.isArray(info?.inputModalities)) {
        ok = info.inputModalities.includes('image')
      }
    } catch {
      ok = null
    }
    visionCache.set(key, { at: Date.now(), ok })
    return ok
  }

  const initialModel = resolveModel()
  const hasPersistentHost = Boolean(getWorkspaceRegistry() && getSessionController())
  if (typeof agents.create !== 'function' && !hasPersistentHost) {
    return unavailable('agents 服务缺少 create/run（DSH 版本不匹配）')
  }
  if (!initialModel && !hasPersistentHost) {
    return unavailable('原生 DSH Agent 需要配置 DYBO_AGENT_PROVIDER 与 DYBO_AGENT_MODEL')
  }

  // 会话级串行锁，防止同一 DSH 会话并发 followup 相互踩踏
  const sessionLocks = new Map<string, Promise<unknown>>()
  const withSessionLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = sessionLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const tail = prev.then(() => gate)
    sessionLocks.set(key, tail)
    try {
      await prev
      return await fn()
    } finally {
      release()
      if (sessionLocks.get(key) === tail) sessionLocks.delete(key)
    }
  }

  const buildContent = async (input: AgentTurnInput, sel?: { provider: string; model: string }): Promise<unknown[]> => {
    let text = input.userText
    const content: unknown[] = []
    let imgs = input.images ?? []
    if (imgs.length && sel) {
      const supportsVision = await canModelSeeImages(sel.provider, sel.model)
      if (supportsVision === false) {
        imgs = []
        text += '\n\n（注：当前选择的模型不支持图片输入，已省略图片附件，请勿编造画面内容。）'
      }
    }
    content.push({ type: 'text', text })
    const attachments = getAttachments()
    for (const img of imgs) {
      if (!attachments?.saveImage) {
        throw new Error('E_MULTIMODAL_UNAVAILABLE: DSH attachments 服务未注入')
      }
      const attachment = await attachments.saveImage({
        data: Buffer.from(img.data, 'base64'),
        mediaType: img.mediaType,
      })
      input.signal?.throwIfAborted()
      content.push({ type: 'image', attachment })
    }
    return content
  }

  const readLastAssistantText = async (
    agent: NativeAgentLike,
    startEventCount: number,
  ): Promise<{ text: string; completed: boolean }> => {
    const events = agent.session.readEvents
      ? await agent.session.readEvents()
      : agent.session.events ?? []
    const slice = events.slice(startEventCount)
    const end = slice.findLast((event) => event.type === 'turn/end') ?? events.findLast((event) => event.type === 'turn/end')
    const completed = (end?.data.reason as { kind?: string } | undefined)?.kind === 'completed'
    const message = (
      slice.findLast((event) => event.type === 'assistant/message') ??
      events.findLast((event) => event.type === 'assistant/message')
    )?.data.message as { content?: Array<{ type: string; text?: string }> } | undefined
    const text =
      message?.content
        ?.filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('') ?? ''
    return { text, completed }
  }

  const workspaceDir =
    options.workspaceDir ||
    (ctx?.dshHome ? join(ctx.dshHome, 'plugins-data', 'dsh-aurabot-douyin', 'workspace') : undefined)
  const workspaceTitle = options.workspaceTitle || DEFAULT_WORKSPACE_TITLE

  const ensureWorkspace = async (reg: WorkspaceRegistryLike): Promise<{ id: string; path: string }> => {
    const dir = workspaceDir || join(process.cwd(), '.dybot-workspace')
    mkdirSync(dir, { recursive: true })
    const existing = reg.list().find((w) => normPath(w.path) === normPath(dir))
    if (existing) return existing
    return reg.create(dir, workspaceTitle)
  }

  const restrictInheritedTools = (scope: NativeScope, wanted?: string[]): (() => void) | undefined => {
    const candidates = (wanted ?? []).filter(Boolean)
    if (!candidates.length) {
      return scope.tools.restrict({ allow: [] })
    }
    try {
      // 直接委托 DSH 内部 scope.tools.restrict 用真实 agent scope 校验 preset 继承工具（如 web_search / web_fetch）
      return scope.tools.restrict({ allow: candidates })
    } catch {
      const allowed: string[] = []
      for (const name of candidates) {
        try {
          const off = scope.tools.restrict({ allow: [name] })
          off()
          allowed.push(name)
        } catch {
          /* ignore unavailable host tool */
        }
      }
      return scope.tools.restrict({ allow: allowed })
    }
  }

  const registerCustomTool = (
    scope: NativeScope,
    tool: NonNullable<AgentTurnInput['tools']>[number],
    sel: { provider: string; model: string } | undefined,
    signal?: AbortSignal,
  ): (() => void) =>
    scope.tools.register({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      output: {
        schema: {},
        render: (_args, value) => {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const rec = value as Record<string, unknown>
            if (Array.isArray(rec._savedImages) && rec._savedImages.length) {
              const rest: Record<string, unknown> = {}
              for (const [k, v] of Object.entries(rec)) {
                if (k !== '_savedImages') rest[k] = v
              }
              const blocks: unknown[] = [{ type: 'text', text: JSON.stringify(rest) }]
              for (const item of rec._savedImages as Array<{ attachment?: unknown; label?: string }>) {
                if (item?.label) blocks.push({ type: 'text', text: item.label })
                if (item?.attachment) blocks.push({ type: 'image', attachment: item.attachment })
              }
              return blocks
            }
          }
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      execute: async (args) => {
        signal?.throwIfAborted()
        const raw = await tool.handler(args as Record<string, unknown>)
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const rec = raw as Record<string, unknown>
          if (Array.isArray(rec._images) && rec._images.length) {
            const imgs = rec._images as Array<{ mediaType?: string; data?: string; label?: string }>
            const rest: Record<string, unknown> = {}
            for (const [k, v] of Object.entries(rec)) {
              if (k !== '_images') rest[k] = v
            }
            const attachments = getAttachments()
            const supportsVision = sel ? await canModelSeeImages(sel.provider, sel.model) : null
            if (supportsVision !== false && attachments?.saveImage) {
              const saved: Array<{ attachment: unknown; label?: string }> = []
              for (const img of imgs.slice(0, 6)) {
                if (!img?.data || !img?.mediaType) continue
                try {
                  const attachment = await attachments.saveImage({
                    data: Buffer.from(img.data, 'base64'),
                    mediaType: img.mediaType,
                  })
                  signal?.throwIfAborted()
                  saved.push({ attachment, ...(img.label ? { label: img.label } : {}) })
                } catch {
                  /* 单张保存失败忽略，保留其余结果 */
                }
              }
              if (saved.length) {
                return JSON.parse(JSON.stringify({ ...rest, _savedImages: saved }))
              }
            }
            return JSON.parse(
              JSON.stringify({
                ...rest,
                visualNote:
                  supportsVision === false
                    ? '当前模型不支持图片输入，无法直接查看取回的画面'
                    : '当前宿主未注入图片附件服务，已返回本地帧路径',
              }),
            )
          }
        }
        return JSON.parse(JSON.stringify(raw) ?? 'null')
      },
    })

  const runPersistent = async (
    reg: WorkspaceRegistryLike,
    ctrl: SessionControllerLike,
    input: AgentTurnInput,
  ): Promise<AgentTurnResult> => {
    return withSessionLock(input.sessionKey, async () => {
      input.signal?.throwIfAborted()
      lastToolsPassed = false
      const ws = await ensureWorkspace(reg)
      const title = (input.sessionTitle || input.sessionKey).slice(0, 80)
      const surface = input.surface || 'dm'
      const archived = new Set((reg.archivedSessionIds ?? []).map(String))

      let sid = options.sessionStore?.get(input.sessionKey)?.dsh_session_id
      let agent: NativeAgentLike | undefined
      if (sid && !archived.has(sid)) {
        try {
          agent = agents.get?.(sid) ?? agents.get?.(`session-${sid}`)
          if (!agent) {
            const resolved = await ctrl.resolveAgent(sid)
            if (resolved?.agent) agent = resolved.agent
          }
        } catch {
          agent = undefined
        }
      }
      if (!agent) {
        const created = await ctrl.create({ workspaceId: ws.id })
        sid = String(created.sessionId)
        try {
          await ctrl.rename?.({ sessionId: sid, title })
        } catch {
          /* ignore rename failure */
        }
        options.sessionStore?.upsert({
          sessionKey: input.sessionKey,
          dshSessionId: sid,
          workspaceId: ws.id,
          title,
          surface,
        })
        const resolved = await ctrl.resolveAgent(sid)
        if (!resolved?.agent) {
          throw new Error(`E_SESSION_RESOLVE_FAILED: ${resolved?.error?.message || '无法恢复新建会话'}`)
        }
        agent = resolved.agent
      } else if (sid) {
        const prevRow = options.sessionStore?.get(input.sessionKey)
        if (prevRow && prevRow.title !== title && !title.includes('unknown')) {
          try {
            await ctrl.rename?.({ sessionId: sid, title })
          } catch {
            /* ignore */
          }
        }
        options.sessionStore?.upsert({
          sessionKey: input.sessionKey,
          dshSessionId: sid,
          workspaceId: ws.id,
          title,
          surface,
        })
      }

      const sel = resolveModel(input.model)
      if (sel && ctrl.agents?.selectForNextRequest) {
        try {
          ctrl.agents.selectForNextRequest(agent, sel)
        } catch {
          /* ignore model select fallback */
        }
      }

      const content = await buildContent(input, sel)
      const offs: Array<() => void> = []
      const scope = agent.ctx
      if (scope) {
        try {
          const off = restrictInheritedTools(scope, input.allowHostTools)
          if (off) offs.push(off)
        } catch {
          /* ignore */
        }
        try {
          offs.push(scope.systemPrompt.suppressRuntimeContext())
        } catch {
          /* ignore */
        }
        try {
          offs.push(scope.systemPrompt.section({ name: 'douyin-turn', order: 0, text: input.systemPrompt, complete: true }))
        } catch {
          /* ignore */
        }
        for (const tool of input.tools ?? []) {
          try {
            offs.push(registerCustomTool(scope, tool, sel, input.signal))
            lastToolsPassed = true
          } catch {
            /* ignore duplicate/unsupported tool */
          }
        }
      }

      const cancel = () => agent!.cancel({ kind: 'disposed' })
      input.signal?.addEventListener('abort', cancel, { once: true })
      const beforeEvents = agent.session.readEvents
        ? (await agent.session.readEvents()).length
        : (agent.session.events?.length ?? 0)
      try {
        input.signal?.throwIfAborted()
        agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content })
        await agent.whenIdle()
        input.signal?.throwIfAborted()
        const { text, completed } = await readLastAssistantText(agent, beforeEvents)
        if (!completed) throw new Error('E_AGENT_TURN_INCOMPLETE')
        return {
          text,
          sessionId: sid ?? agent.id,
          toolsPassed: lastToolsPassed,
        }
      } finally {
        input.signal?.removeEventListener('abort', cancel)
        for (const off of offs.reverse()) {
          try {
            off()
          } catch {
            /* ignore cleanup error */
          }
        }
      }
    })
  }

  const runEphemeral = async (input: AgentTurnInput): Promise<AgentTurnResult> => {
    input.signal?.throwIfAborted()
    lastToolsPassed = false
    const sel = resolveModel(input.model)
    if (!sel) throw new Error('E_AGENT_UNAVAILABLE: 未配置模型（DYBO_AGENT_PROVIDER / DYBO_AGENT_MODEL）')
    const content = await buildContent(input, sel)
    const sessionId = `dybot-${randomUUID()}`
    const handle = await agents.create!({
      sessionId,
      agentOptions: { provider: sel.provider, model: sel.model },
      signal: input.signal,
      setup(scope) {
        restrictInheritedTools(scope, input.allowHostTools)
        scope.systemPrompt.suppressRuntimeContext()
        scope.systemPrompt.section({ name: 'douyin-turn', order: 0, text: input.systemPrompt, complete: true })
        for (const tool of input.tools ?? []) {
          registerCustomTool(scope, tool, sel, input.signal)
        }
        lastToolsPassed = Boolean(input.tools?.length)
      },
    })
    const cancel = () => handle.agent.cancel({ kind: 'disposed' })
    input.signal?.addEventListener('abort', cancel, { once: true })
    try {
      input.signal?.throwIfAborted()
      handle.agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content })
      await handle.agent.whenIdle()
      input.signal?.throwIfAborted()
      const { text, completed } = await readLastAssistantText(handle.agent, 0)
      if (!completed) throw new Error('E_AGENT_TURN_INCOMPLETE')
      return {
        text,
        sessionId: handle.agent.id,
        toolsPassed: Boolean(input.tools?.length),
      }
    } finally {
      input.signal?.removeEventListener('abort', cancel)
      await handle.dispose()
      if (input.ephemeral && ctx?.dshHome) {
        try {
          rmSync(join(ctx.dshHome, 'sessions', '_no-cwd', sessionId), { recursive: true, force: true })
        } catch {
          /* ignore cleanup error */
        }
      }
    }
  }

  return {
    available: true,
    get lastToolsPassed() {
      return lastToolsPassed
    },
    get persistentSessions() {
      return Boolean(getWorkspaceRegistry() && getSessionController())
    },
    async run(input) {
      if (input.ephemeral && typeof agents.create === 'function') return runEphemeral(input)
      const reg = getWorkspaceRegistry()
      const ctrl = getSessionController()
      if (reg && ctrl) return runPersistent(reg, ctrl, input)
      return runEphemeral(input)
    },
  }
}
