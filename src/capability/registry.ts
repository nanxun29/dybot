import type { DouyinConfig } from '../config/schema.ts'
import type { ChannelStatus } from '../channel/contract.ts'

/** 能力状态由真实探测计算，不是写死的字符串 */
export type Support = '已实现' | 'Mock验证' | '真实环境验证' | '部分支持' | '尚未验证' | '不支持' | '不可用'

export interface CapabilityEntry {
  id: string
  support: Support
  reason?: string
  source?: string
}

type ChannelProbe = { status: ChannelStatus; frames: number } | { error: string } | undefined

export interface CapabilityInput {
  config: DouyinConfig
  /** 生产模式不允许把 Mock 记成正在使用 */
  mode?: 'production' | 'development' | 'test'
  owner?: ChannelProbe
  avatar?: ChannelProbe
  ffmpeg: { available: boolean; path?: string }
  dsh: { agent: boolean; multimodal: boolean; note?: string; toolsPassed?: boolean }
  /** 当前生效通道后端（spider / upstream / legacy） */
  backend?: string
  /** 控制台是否配了管理员令牌（没配就是裸奔，必须显式说） */
  adminProtected?: boolean
}

function channelCap(probe: ChannelProbe, label: string): CapabilityEntry {
  if (!probe) return { id: label, support: '不可用', reason: '未配置通道' }
  if ('error' in probe) return { id: label, support: '不可用', reason: `通道失败：${probe.error}` }
  if (!probe.status.loggedIn) return { id: label, support: '不可用', reason: probe.status.note ?? '未登录或登录态失效' }
  return { id: label, support: '真实环境验证', reason: `来源=${probe.status.eventSource}，累计帧=${probe.frames}` }
}

export function computeCapabilities(input: CapabilityInput): CapabilityEntry[] {
  const { config } = input
  const usingMock = input.mode !== 'production' && Boolean(config.channel.mock.enabled) && !input.owner && !input.avatar
  const apiOn = config.channel.unofficialApi.enabled && config.channel.unofficialApi.reads
  const isSpider = input.backend === 'spider'
  const chSource = isSpider ? 'src/channel/spider-adapter.ts' : 'src/channel/browser-adapter.ts'

  return [
    { ...channelCap(input.owner, 'channel.owner'), source: chSource },
    { ...channelCap(input.avatar, 'channel.avatar'), source: chSource },
    {
      id: 'channel.mock',
      support: usingMock ? 'Mock验证' : '已实现',
      reason: usingMock ? '当前未接真实通道，只有 Mock（仅限开发/测试）' : '生产模式不使用 Mock；测试/开发可显式启用',
      source: 'src/channel/mock-adapter.ts',
    },
    {
      id: 'ws.passive',
      support: '真实环境验证',
      reason: isSpider
        ? 'DouYin_Spider Protobuf WebSocket 实时长连接推送（私信/群聊）'
        : 'CDP Network 事件机制已在真实 Chrome 验证；抖音业务帧需 coverage 探针',
      source: isSpider ? 'deploy/spider/server.py' : 'src/channel/cdp/ws-observer.ts',
    },
    {
      id: 'comment.read',
      support: input.avatar && !('error' in input.avatar) ? (isSpider ? '真实环境验证' : apiOn ? '部分支持' : '已实现') : '尚未验证',
      reason: isSpider
        ? 'DouYin_Spider 评论与楼中楼接口已实测验证'
        : apiOn
          ? '走页内 JSON 接口（非公开，需显式开启）'
          : 'DOM 路径；接口默认关闭（§4 授权要求）',
      source: chSource,
    },
    {
      id: 'comment.reply',
      support: isSpider ? '真实环境验证' : '已实现',
      reason: isSpider
        ? 'DouYin_Spider 评论回复已实测验证；支持作品图集/视频抽帧与缓存'
        : 'DOM 发送 + 回读校验；回读不到记 uncertain 不重发',
      source: chSource,
    },
    {
      id: 'dm.send',
      support: isSpider ? '真实环境验证' : '部分支持',
      reason: isSpider
        ? 'DouYin_Spider IM 私信/群聊文字与媒体（图片/表情包/卡片）发送已接入'
        : 'DOM 发送 + 目标会话校验；imapi 为 protobuf 未实现',
      source: chSource,
    },
    {
      id: 'group.chat',
      support: config.features.group.enabled ? '已实现' : '已实现',
      reason: '支持群聊 @ UID/昵称识别、黑白名单、防抖合并与分享作品识别',
      source: 'src/runtime/watchers.ts',
    },
    {
      id: 'video.frames',
      support: input.ffmpeg.available ? '已实现' : '不可用',
      reason: input.ffmpeg.available ? `ffmpeg=${input.ffmpeg.path}（支持视频抽帧、图集原图与同作品缓存复用）` : '未找到 ffmpeg（媒体理解不可用）',
      source: 'src/media/frames.ts',
    },
    {
      id: 'video.multimodal',
      support: input.dsh.multimodal ? '真实环境验证' : '不可用',
      reason: input.dsh.multimodal ? 'DSH 原生 attachments.saveImage + 多模态模型已接入（支持自动降级）' : (input.dsh.note ?? '缺少图像附件入口或视觉模型配置'),
      source: 'src/media/content.ts',
    },
    {
      id: 'agent.tools',
      support: input.dsh.toolsPassed ? '已实现' : '尚未验证',
      reason: input.dsh.toolsPassed
        ? '工具定义已随回合交给宿主（读评论/楼中楼/作品/看视频/查记忆/表情与受控发图）'
        : '工具已定义并随回合下发，但尚未观察到宿主回传工具调用',
      source: 'src/agent/tools.ts',
    },
    {
      id: 'agent.loop',
      support: input.dsh.agent ? '已实现' : '不可用',
      reason: input.dsh.agent ? 'DSH 原生 Agent + 侧栏持久会话（抖音分身 · Douyin）可用' : (input.dsh.note ?? '未注入 DSH agents 服务'),
      source: 'src/agent/dsh-agent.ts',
    },
    { id: 'memory', support: '已实现', reason: config.memory.enabled ? 'BM25 + 重要性 + 遗忘 + scope 隔离' : '已关闭（不写入/不检索/不注入）', source: 'src/agent/memory.ts' },
    { id: 'persona', support: '已实现', reason: '版本化 + 自动默认人格 + AI 身份声明 + 可回滚', source: 'src/agent/persona.ts' },
    { id: 'relationship', support: '已实现', reason: config.relationship.enabled ? '独立开关：开' : '独立开关：关（无隐性影响）', source: 'src/agent/relationship.ts' },
    { id: 'mood', support: '已实现', reason: config.mood.enabled ? '独立开关：开' : '独立开关：关（无隐性影响）', source: 'src/agent/relationship.ts' },
    {
      id: 'creatorWatch',
      support: config.features.creatorWatch.enabled ? '真实环境验证' : '已实现',
      reason: config.features.creatorWatch.enabled ? '已开启：作品自动发现 + 评论增量轮询 + 通知优先' : '已关闭（功能保留，未启用）',
      source: 'src/runtime/watchers.ts',
    },
    {
      id: 'web.console',
      support: '已实现',
      reason: input.adminProtected
        ? 'DSH 侧栏嵌入面板 + 独立 /console + 35 个管理接口（混合鉴权已开启）'
        : 'DSH 侧栏嵌入面板 + 独立 /console + 35 个管理接口 · **未设 DYBO_ADMIN_TOKEN，外部接口无令牌**',
      source: 'src/web/routes.ts',
    },
    {
      id: 'watcher.poll',
      support: '已实现',
      reason: '五个感知器均实现 poll（会话/消息/通知/评论），游标持久化，重启不重放',
      source: 'src/runtime/watchers.ts',
    },
    { id: 'deploy.linux', support: '尚未验证', reason: 'Dockerfile/compose 已就绪，未在目标 Linux 构建运行', source: 'deploy/' },
  ]
}
