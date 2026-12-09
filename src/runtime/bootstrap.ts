import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import type { DouyinChannel } from '../channel/contract.ts'
import type { DouyinConfig } from '../config/schema.ts'
import { createProcessRunner } from '../media/runner.ts'
import { createMockChannel } from '../channel/mock-adapter.ts'
import { attachBrowser } from './attach.ts'
import { computeCapabilities, type CapabilityEntry } from '../capability/registry.ts'
import { createDshAgentRunner, type AgentHostCtx, type AgentRunner, type DshSessionStore } from '../agent/dsh-agent.ts'

export type ChannelState =
  | { kind: 'real'; channel: DouyinChannel; frames: () => number; close: () => void | Promise<void> }
  | { kind: 'mock'; channel: DouyinChannel }
  | { kind: 'unavailable'; reason: string }

export interface BootstrapInput {
  config: DouyinConfig
  /** 生产 = 必须真实通道；开发/测试才允许 mock */
  mode: 'production' | 'development' | 'test'
  endpoints?: { owner?: string; avatar?: string }
  framesDir?: string
  workspaceDir?: string
  sessionStore?: DshSessionStore
  host?: AgentHostCtx
}

export interface BootstrapResult {
  owner: ChannelState
  avatar: ChannelState
  agent: AgentRunner
  capabilities: CapabilityEntry[]
  blockers: string[]
}

function ffmpegProbe(config: DouyinConfig): { available: boolean; path?: string } {
  const bin = config.media.ffmpegPath || 'ffmpeg'
  try {
    execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 5000 })
    return { available: true, path: bin }
  } catch {
    return { available: false, path: existsSync(bin) ? bin : undefined }
  }
}

/**
 * 生产装配：
 * 1) 真实通道失败 → 状态为 unavailable（带原因），**绝不静默换 Mock**；
 * 2) Mock 只在 development/test 明确允许时使用；
 * 3) 能力清单由这里的真实探测结果算出。
 */
export async function bootstrapChannels(input: BootstrapInput): Promise<BootstrapResult> {
  const { config, mode } = input
  const blockers: string[] = []
  const allowMock = mode !== 'production' && config.channel.mock.enabled

  const wantReal = config.channel.browser.enabled

  const isSpiderBackend = process.env.DYBO_BROWSER_BACKEND === 'spider'
  const spiderFallback = process.env.DOUYIN_SPIDER_ENDPOINT || 'http://douyin-spider:9300'

  const attach = async (role: 'owner' | 'avatar', endpoint?: string): Promise<ChannelState> => {
    if (!wantReal) return { kind: 'unavailable', reason: 'channel.browser.enabled=false' }
    const effectiveEndpoint = isSpiderBackend
      ? (role === 'owner' ? process.env.DOUYIN_OWNER_SPIDER : process.env.DOUYIN_AVATAR_SPIDER) || spiderFallback
      : endpoint
    if (!effectiveEndpoint) return { kind: 'unavailable', reason: `未配置 ${role} 的通道端点` }
    try {
      const a = await attachBrowser({
        role,
        endpoint: effectiveEndpoint,
        fallbackCdpEndpoint: isSpiderBackend && role === 'avatar' ? (endpoint || process.env.DOUYIN_AVATAR_CDP) : undefined,
        ownerName: config.accounts.owner.nickname,
        avatarUid: config.accounts.avatar.uid,
        avatarNickname: config.accounts.avatar.nickname,
        directory: input.framesDir ? join(dirname(input.framesDir), 'upstream', role) : undefined,
        framesDir: input.framesDir,
        maxVideoDurationSeconds: config.media.maxVideoDurationSeconds,
        frameRunner: createProcessRunner({ command: config.media.ffmpegPath || 'ffmpeg', timeoutMs: 60_000 }),
      })
      return { kind: 'real', channel: a.channel, frames: () => a.observer.stats().frames, close: a.close }
    } catch (e) {
      return { kind: 'unavailable', reason: `${role} 通道连接失败：${(e as Error).message}` }
    }
  }

  let owner = await attach('owner', input.endpoints?.owner)
  let avatar = await attach('avatar', input.endpoints?.avatar)

  const ownerReason = owner.kind === 'unavailable' ? owner.reason : undefined
  const avatarReason = avatar.kind === 'unavailable' ? avatar.reason : undefined
  if (ownerReason) blockers.push(`owner: ${ownerReason}`)
  if (avatarReason) blockers.push(`avatar: ${avatarReason}`)

  if (mode === 'production') {
    // 生产环境不允许用 Mock 顶替
  } else if (allowMock) {
    if (owner.kind !== 'real') owner = { kind: 'mock', channel: createMockChannel({ role: 'owner' }) }
    if (avatar.kind !== 'real') avatar = { kind: 'mock', channel: createMockChannel({ role: 'avatar' }) }
  }

  const agent = createDshAgentRunner(input.host, {
    provider: process.env.DYBO_AGENT_PROVIDER,
    model: process.env.DYBO_AGENT_MODEL,
    workspaceDir: input.workspaceDir,
    sessionStore: input.sessionStore,
  })

  try {
    const realStatuses = await Promise.all(
      [owner, avatar].map(async (s) => (s.kind === 'real' ? s.channel.status() : undefined)),
    )

    const capabilities = computeCapabilities({
      config,
      mode,
      owner: owner.kind === 'real' && realStatuses[0] ? { status: realStatuses[0], frames: (owner as { frames: () => number }).frames() } : undefined,
      avatar: avatar.kind === 'real' && realStatuses[1] ? { status: realStatuses[1], frames: (avatar as { frames: () => number }).frames() } : undefined,
      ffmpeg: ffmpegProbe(config),
      dsh: {
        agent: agent.available,
        multimodal: Boolean(config.media.visionModel && input.host?.attachments?.saveImage) && agent.available,
        note: agent.reason,
        toolsPassed: agent.lastToolsPassed,
      },
      backend: isSpiderBackend ? 'spider' : (process.env.DYBO_BROWSER_BACKEND || 'upstream'),
      adminProtected: Boolean(process.env.DYBO_ADMIN_TOKEN),
    })

    return { owner, avatar, agent, capabilities, blockers }
  } catch (error) {
    for (const state of [owner, avatar]) {
      if (state.kind === 'real') { try { await state.close() } catch { /* close the other account too */ } }
    }
    throw error
  }
}
