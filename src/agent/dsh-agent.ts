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
  signal?: AbortSignal
}

export interface AgentTurnResult {
  text: string
  sessionId?: string
  steps?: number
}

export interface AgentRunner {
  readonly available: boolean
  readonly reason?: string
  run(input: AgentTurnInput): Promise<AgentTurnResult>
}

/** 宿主 ctx 里我们依赖的最小面（避免硬依赖具体类型） */
export interface AgentHostCtx {
  agents?: {
    create?: (opts: Record<string, unknown>) => Promise<{ id?: string }>
    run?: (opts: Record<string, unknown>) => Promise<{ text?: string; output?: string; steps?: number }>
    prompt?: (agentId: string, content: unknown) => Promise<{ text?: string }>
  }
  sessions?: { create?: (opts: Record<string, unknown>) => Promise<{ id?: string }>; get?: (id: string) => unknown }
  get?: (name: string) => unknown
  llm?: { models?: () => Promise<unknown> | unknown }
}

function hasFn(v: unknown): boolean {
  return typeof v === 'function'
}

export function createDshAgentRunner(ctx: AgentHostCtx | undefined): AgentRunner {
  const agents = ctx?.agents ?? (hasFn(ctx?.get) ? (ctx!.get!('agents') as AgentHostCtx['agents']) : undefined)

  if (!agents) {
    return {
      available: false,
      reason: '宿主没有注入 agents 服务（插件 inject 未满足或运行在无 Agent 的环境）',
      run: async () => {
        throw new Error('E_AGENT_UNAVAILABLE')
      },
    }
  }
  if (!hasFn(agents.run) && !hasFn(agents.prompt)) {
    return {
      available: false,
      reason: 'agents 服务存在但没有 run/prompt 方法（DSH 版本不匹配）',
      run: async () => {
        throw new Error('E_AGENT_API_MISMATCH')
      },
    }
  }

  return {
    available: true,
    async run(input) {
      const content = input.images?.length
        ? [
            { type: 'text', text: input.userText },
            ...input.images.map((img) => ({
              type: 'image',
              source: { type: 'base64', media_type: img.mediaType, data: img.data },
            })),
          ]
        : input.userText

      if (hasFn(agents.prompt) && hasFn(agents.create)) {
        const created = await agents.create!({
          preset: 'douyin-social',
          sessionKey: input.sessionKey,
          systemPrompt: input.systemPrompt,
          signal: input.signal,
        })
        const out = await agents.prompt!(String(created?.id ?? input.sessionKey), content)
        return { text: String(out?.text ?? ''), sessionId: created?.id }
      }

      const out = await agents.run!({
        sessionKey: input.sessionKey,
        systemPrompt: input.systemPrompt,
        content,
        signal: input.signal,
      })
      return { text: String(out?.text ?? out?.output ?? ''), steps: out?.steps }
    },
  }
}
