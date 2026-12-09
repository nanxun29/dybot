import { randomUUID } from 'node:crypto'

/**
 * DSH 原生 Agent 适配层。
 *
 * 只做「把运行时接到宿主已有的 Agent Loop 上」这一件事：
 * - 有宿主服务就用宿主；
 * - 没有就明确返回 unavailable，**不伪造回复**、不退回单次 LLM 拼接。
 */
export interface AgentTurnInput {
  sessionKey: string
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
  run(input: AgentTurnInput): Promise<AgentTurnResult>
}

/** Structural seam for the current DSH registry (verified against rc.5 source). */
export interface NativeScope {
  systemPrompt: {
    section(section: { name: string; order: number; text: string; complete?: boolean }): () => void
    suppressRuntimeContext(): () => void
  }
  tools: {
    restrict(filter: { allow: string[] }): () => void
    register(definition: {
      name: string; description: string; parameters: Record<string, unknown>
      output: { schema: Record<string, unknown>; render: (args: unknown, value: unknown) => unknown[] }
      execute: (args: unknown) => Promise<unknown>
    }): () => void
  }
}

export interface NativeHandle {
  agent: {
    id: string
    followup(message: { id: string; role: 'user'; source: { kind: 'user' }; content: unknown[] }): void
    whenIdle(): Promise<void>
    cancel(cause: { kind: 'disposed' }): void
    session: {
      events?: Array<{ type: string; data: Record<string, unknown> }>
      readEvents?: () => Promise<Array<{ type: string; data: Record<string, unknown> }>>
    }
  }
  dispose(): Promise<void>
}

export interface NativeCreateOptions {
  sessionId: string
  agentOptions: { provider: string; model: string }
  signal?: AbortSignal
  setup: (scope: NativeScope) => void
}

export interface AgentHostCtx {
  agents?: {
    create?: (opts: NativeCreateOptions) => Promise<NativeHandle>
    // Older explicitly exposed run API; never infer prompt() compatibility.
    run?: (opts: Record<string, unknown>) => Promise<{ text?: string; output?: string; steps?: number }>
  }
  attachments?: { saveImage(input: { data: Uint8Array; mediaType: string }): Promise<unknown> }
  get?: (name: string) => unknown
}

function unavailable(reason: string): AgentRunner {
  return { available: false, reason, run: async () => { throw new Error(`E_AGENT_UNAVAILABLE: ${reason}`) } }
}

export function createDshAgentRunner(
  ctx: AgentHostCtx | undefined,
  options: { provider?: string; model?: string } = {},
): AgentRunner {
  let agents = ctx?.agents
  try { agents ??= ctx?.get?.('agents') as AgentHostCtx['agents'] } catch { /* unavailable */ }
  if (!agents) return unavailable('宿主没有注入 agents 服务')
  let lastToolsPassed = false

  if (typeof agents.run === 'function') {
    return {
      available: true,
      get lastToolsPassed() { return lastToolsPassed },
      async run(input) {
        input.signal?.throwIfAborted()
        const content = input.images?.length
          ? [{ type: 'text', text: input.userText }, ...input.images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } }))]
          : input.userText
        const tools = input.tools?.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, execute: t.handler }))
        const out = await agents!.run!({ sessionKey: input.sessionKey, systemPrompt: input.systemPrompt, content, tools, signal: input.signal })
        lastToolsPassed = Boolean(tools?.length)
        return { text: String(out.text ?? out.output ?? ''), steps: out.steps, toolsPassed: lastToolsPassed }
      },
    }
  }
  if (typeof agents.create !== 'function') return unavailable('agents 服务缺少 create/run（DSH 版本不匹配）')
  if (!options.provider || !options.model) return unavailable('原生 DSH Agent 需要配置 DYBO_AGENT_PROVIDER 与 DYBO_AGENT_MODEL')
  const provider = options.provider
  const model = options.model
  return {
    available: true,
    get lastToolsPassed() { return lastToolsPassed },
    async run(input) {
      input.signal?.throwIfAborted()
      lastToolsPassed = false
      const content: unknown[] = [{ type: 'text', text: input.userText }]
      for (const img of input.images ?? []) {
        if (!ctx?.attachments?.saveImage) throw new Error('E_MULTIMODAL_UNAVAILABLE: DSH attachments 服务未注入')
        const attachment = await ctx.attachments.saveImage({ data: Buffer.from(img.data, 'base64'), mediaType: img.mediaType })
        input.signal?.throwIfAborted()
        content.push({ type: 'image', attachment })
      }
      // A fresh owned scope per turn cannot inherit host shell/fs tools or another actor's history.
      // Durable social context and long-term memory are injected from dybot's own store.
      const handle = await agents!.create!({
        sessionId: `dybot-${randomUUID()}`,
        agentOptions: { provider, model: input.model || model },
        signal: input.signal,
        setup(scope) {
          scope.tools.restrict({ allow: [] })
          scope.systemPrompt.suppressRuntimeContext()
          scope.systemPrompt.section({ name: 'douyin-turn', order: 0, text: input.systemPrompt, complete: true })
          for (const tool of input.tools ?? []) {
            scope.tools.register({
              name: tool.name, description: tool.description, parameters: tool.inputSchema,
              output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
              execute: async (args) => {
                input.signal?.throwIfAborted()
                // JSON drops optional undefined fields; DSH requires lossless JSON tool results.
                return JSON.parse(JSON.stringify(await tool.handler(args as Record<string, unknown>)) ?? 'null')
              },
            })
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
        const events = handle.agent.session.readEvents
          ? await handle.agent.session.readEvents()
          : handle.agent.session.events ?? []
        const end = events.findLast((event) => event.type === 'turn/end')
        if ((end?.data.reason as { kind?: string } | undefined)?.kind !== 'completed') {
          throw new Error('E_AGENT_TURN_INCOMPLETE')
        }
        const message = events.findLast((event) => event.type === 'assistant/message')?.data.message as
          { content?: Array<{ type: string; text?: string }> } | undefined
        return {
          text: message?.content?.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('') ?? '',
          sessionId: handle.agent.id,
          toolsPassed: Boolean(input.tools?.length),
        }
      } finally {
        input.signal?.removeEventListener('abort', cancel)
        await handle.dispose()
      }
    },
  }
}
