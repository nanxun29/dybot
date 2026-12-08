import type { ChannelEvent } from '../types.ts'
import type { DouyinChannel } from '../channel/contract.ts'
import type { DouyinConfig } from '../config/schema.ts'
import { readableScopes } from './memory.ts'

/**
 * Agent 工具集：交给 DSH Agent Loop 自主调用。
 *
 * 这里的关键是**权限边界**：工具只暴露「当前会话有权做的事」。
 * 评论线程里的会话拿不到私信记忆，群聊拿不到成员私信，Owner 通道一律只读。
 */
export interface AgentTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  handler: (input: Record<string, unknown>) => Promise<unknown>
}

export interface ToolDeps {
  channel: DouyinChannel
  memory: {
    recall: (q: {
      query: string
      scopes: string[]
      limit?: number
      importanceFloor?: number
      now?: number
      halfLifeDays?: number
      bm25?: { k1: number; b: number }
    }) => Array<{ text: string; kind: string; importance: number }>
  }
  getConfig: () => DouyinConfig
  /** 只读 ActorContext：由 Pipeline 在每次回合前设置，工具据此判权限 */
  actor: () => { surface: 'dm' | 'group' | 'comment'; contactUid?: string; groupId?: string }
  now?: () => number
}

export function createAgentTools(deps: ToolDeps): AgentTool[] {
  const cfg = () => deps.getConfig()
  const now = () => deps.now?.() ?? Date.now()

  return [
    {
      name: 'douyin_read_comments',
      description: '读取指定作品下的评论列表（只读）。用于了解一个作品下的讨论内容。',
      inputSchema: {
        type: 'object',
        properties: {
          workId: { type: 'string', description: '作品 ID' },
          limit: { type: 'number', description: '最多读取条数，默认 20' },
        },
        required: ['workId'],
      },
      async handler(input) {
        const workId = String(input.workId ?? '')
        if (!workId) return { error: 'workId 必填' }
        const limit = Math.min(Number(input.limit ?? 20) || 20, 50)
        const page = await deps.channel.listComments({ workId, limit })
        return {
          workId,
          items: page.items.map((c) => ({
            commentId: c.commentId,
            authorId: c.authorId,
            authorName: c.authorName,
            text: c.text,
            replyCount: c.replyCount,
          })),
        }
      },
    },
    {
      name: 'douyin_read_thread',
      description: '读取某条评论下的楼中楼回复（只读）。用于理解一段对话的完整上下文。',
      inputSchema: {
        type: 'object',
        properties: {
          workId: { type: 'string' },
          commentId: { type: 'string' },
        },
        required: ['workId', 'commentId'],
      },
      async handler(input) {
        const workId = String(input.workId ?? '')
        const commentId = String(input.commentId ?? '')
        if (!workId || !commentId) return { error: 'workId 与 commentId 必填' }
        const items = await deps.channel.readThread({ workId, commentId })
        return {
          items: items.slice(0, 50).map((c) => ({
            commentId: c.commentId,
            authorId: c.authorId,
            authorName: c.authorName,
            text: c.text,
          })),
        }
      },
    },
    {
      name: 'douyin_get_work',
      description: '获取作品元信息（标题、作者、时长、是否图集）。注意：这不是画面内容。',
      inputSchema: {
        type: 'object',
        properties: { workId: { type: 'string' } },
        required: ['workId'],
      },
      async handler(input) {
        const workId = String(input.workId ?? '')
        if (!workId) return { error: 'workId 必填' }
        return deps.channel.getWork({ workId })
      },
    },
    {
      name: 'douyin_watch_work',
      description:
        '抽取作品在指定时间点的真实画面（会调用 ffmpeg）。返回每帧的时间与本地路径。若失败会明确返回 error，此时不得描述视频内容。',
      inputSchema: {
        type: 'object',
        properties: {
          workId: { type: 'string' },
          seconds: {
            type: 'array',
            items: { type: 'number' },
            description: '要抽取的时间点（秒）。不传则按默认间隔抽帧。',
          },
        },
        required: ['workId'],
      },
      async handler(input) {
        const workId = String(input.workId ?? '')
        if (!workId) return { error: 'workId 必填' }
        const c = cfg()
        if (!c.media.enabled || !c.media.visualUnderstanding) {
          return { error: '视觉理解已关闭，不能观看作品' }
        }
        const seconds = Array.isArray(input.seconds) ? (input.seconds as number[]).map(Number).filter(Number.isFinite) : undefined
        if (seconds && seconds.length > (c.media.maxFrames ?? 6)) {
          return { error: `一次最多取 ${c.media.maxFrames ?? 6} 帧` }
        }
        try {
          const frames = await deps.channel.extractFrames({ workId, seconds })
          return {
            frames: frames.map((f) => ({ seconds: f.seconds, path: f.localPath })),
            note: frames.length ? '这些是实际采样到的画面，只能据此回答' : '没有取到画面',
          }
        } catch (e) {
          // 失败必须是失败：让模型知道"看不到"，而不是拿到空数组后自己脑补
          return { error: `取帧失败：${(e as Error).message}`, canDescribeVideo: false }
        }
      },
    },
    {
      name: 'douyin_recall_memory',
      description:
        '检索长期记忆。只能读到当前会话有权访问的记忆（私信读联系人记忆，群聊读群公开内容，评论不读私信）。',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'number' } },
        required: ['query'],
      },
      async handler(input) {
        const c = cfg()
        if (!c.memory.enabled) return { error: '长期记忆已关闭', items: [] }
        const actor = deps.actor()
        const scopes = readableScopes({
          kind: actor.surface,
          contactUid: actor.contactUid,
          groupId: actor.groupId,
        })
        const items = deps.memory.recall({
          query: String(input.query ?? ''),
          scopes,
          limit: Math.min(Number(input.limit ?? c.memory.recallLimit) || c.memory.recallLimit, 20),
          importanceFloor: c.memory.importanceFloor,
          halfLifeDays: c.memory.decayHalfLifeDays,
          bm25: c.memory.bm25,
          now: now(),
        })
        return { items: items.map((m) => ({ text: m.text, kind: m.kind, importance: m.importance })) }
      },
    },
  ]
}

/** 把事件映射成工具可用的 actor 上下文（决定工具能读到什么） */
export function actorOf(event: ChannelEvent): { surface: 'dm' | 'group' | 'comment'; contactUid?: string; groupId?: string } {
  if (event.type === 'dm.received') return { surface: 'dm', contactUid: event.actorId }
  if (event.type.startsWith('group.')) return { surface: 'group', groupId: event.groupId, contactUid: event.actorId }
  return { surface: 'comment' }
}
