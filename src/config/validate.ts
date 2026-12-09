import type { DouyinConfig } from './schema.ts'
import { SCHEMA_VERSION, TRIGGER_CONDITIONS } from './schema.ts'
import { clampLimits } from './merge.ts'

export interface ValidationIssue {
  path: string
  message: string
}

export interface ValidationResult {
  ok: boolean
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  /** 规整后的配置：能安全修正的已修正，不能修正的原样保留 */
  config: DouyinConfig
}

const RUN_MODES = new Set(['disabled', 'observe', 'draft', 'approval', 'auto'])
const FEATURE_MODES = new Set([...RUN_MODES, 'inherit'])
const MEDIA_STRATEGIES = new Set(['disabled', 'metadata', 'on_demand', 'keyframes', 'detailed'])
const DEPLOY_MODES = new Set(['headless', 'xvfb', 'remote-cdp'])
const ASR_PROVIDERS = new Set(['local_whisper', 'dsh', 'cloud', 'none'])
const CW_TRIGGERS = new Set(['mention_only', 'owner_requested', 'question_only', 'selected', 'all'])
const CW_SCOPES = new Set(['all', 'latest', 'ids', 'window'])
const LIST_MODES = new Set(['auto', 'all', 'whitelist', 'blacklist'])

const NUMERIC_UID = /^\d{1,40}$/

export function validateConfig(input: DouyinConfig): ValidationResult {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  const config: DouyinConfig = structuredClone(input)

  const err = (path: string, message: string) => errors.push({ path, message })
  const warn = (path: string, message: string) => warnings.push({ path, message })
  const clamp = (path: string, value: number, min: number, max: number): number => {
    if (!Number.isFinite(value)) {
      warn(path, `不是有效数字，已按 ${min} 处理`)
      return min
    }
    if (value < min) {
      warn(path, `${value} 低于下限，已提升到 ${min}`)
      return min
    }
    if (value > max) {
      warn(path, `${value} 超过上限，已压到 ${max}`)
      return max
    }
    return value
  }

  // R0 schemaVersion
  if (config.schemaVersion !== SCHEMA_VERSION) {
    err('schemaVersion', `期望 ${SCHEMA_VERSION}，实际 ${config.schemaVersion}；请先执行迁移`)
  }

  // R1 枚举
  if (!RUN_MODES.has(config.runtime.mode)) err('runtime.mode', `非法值 ${config.runtime.mode}`)
  const featureChecks: Array<[string, string]> = [
    ['features.privateMessage.mode', config.features.privateMessage.mode],
    ['features.group.mode', config.features.group.mode],
    ['features.creatorWatch.mode', config.features.creatorWatch.mode],
    ['features.otherWorks.mode', config.features.otherWorks.mode],
  ]
  for (const [path, value] of featureChecks) {
    if (!FEATURE_MODES.has(value)) err(path, `非法模式 ${value}`)
  }
  if (config.features.privateMessage.listMode && !LIST_MODES.has(config.features.privateMessage.listMode)) {
    err('features.privateMessage.listMode', `非法名单模式 ${config.features.privateMessage.listMode}`)
  }
  if (config.features.group.listMode && !LIST_MODES.has(config.features.group.listMode)) {
    err('features.group.listMode', `非法名单模式 ${config.features.group.listMode}`)
  }
  if (!MEDIA_STRATEGIES.has(config.media.strategy)) err('media.strategy', `非法值 ${config.media.strategy}`)

  // R1b 触发矩阵：每个条件都要有规则，且枚举合法
  const RULE_MEDIA = new Set(['inherit', 'disabled', 'metadata', 'keyframes', 'detailed'])
  const RULE_MEMORY = new Set(['inherit', 'off', 'contact', 'public'])
  for (const scope of ['ownerWorks', 'otherWorks'] as const) {
    const matrix = config.features.triggers[scope]
    for (const condition of TRIGGER_CONDITIONS) {
      const rule = matrix[condition]
      const path = `features.triggers.${scope}.${condition}`
      if (!rule) {
        err(path, '缺少规则')
        continue
      }
      if (!FEATURE_MODES.has(rule.mode)) err(`${path}.mode`, `非法模式 ${rule.mode}`)
      if (!RULE_MEDIA.has(rule.mediaPolicy)) err(`${path}.mediaPolicy`, `非法值 ${rule.mediaPolicy}`)
      if (!RULE_MEMORY.has(rule.memoryPolicy)) err(`${path}.memoryPolicy`, `非法值 ${rule.memoryPolicy}`)
      if (rule.maxPerHour < 0) err(`${path}.maxPerHour`, '不能为负')
      if (rule.cooldownMs < 0) err(`${path}.cooldownMs`, '不能为负')
      if (rule.commentMaxAgeHours < 0) err(`${path}.commentMaxAgeHours`, '不能为负')
    }
  }

  // R1c 非公开接口：写操作永远不得用于发送链路
  if (config.channel.unofficialApi.writes && !config.channel.unofficialApi.enabled) {
    err('channel.unofficialApi.writes', '启用写入前必须先启用 unofficialApi.enabled')
  }
  if (!ASR_PROVIDERS.has(config.media.asrProvider)) err('media.asrProvider', `非法值 ${config.media.asrProvider}`)
  if (!CW_TRIGGERS.has(config.features.creatorWatch.trigger)) {
    err('features.creatorWatch.trigger', `非法值 ${config.features.creatorWatch.trigger}`)
  }
  if (!CW_SCOPES.has(config.features.creatorWatch.scope)) {
    err('features.creatorWatch.scope', `非法值 ${config.features.creatorWatch.scope}`)
  }

  // R2 监控参数
  if (config.features.creatorWatch.latestCount < 1) err('features.creatorWatch.latestCount', '至少为 1')
  if (config.features.creatorWatch.pollingIntervalSeconds < 60) {
    err('features.creatorWatch.pollingIntervalSeconds', '不得低于 60 秒（风控下限）')
  }

  // R3 合并窗口
  config.features.privateMessage.mergeWindowMs = clamp(
    'features.privateMessage.mergeWindowMs',
    config.features.privateMessage.mergeWindowMs,
    1000,
    60_000,
  )

  // R4 仅做类型/非负规范化，不再静默截断用户自设的频控上限（0 表示不限制）
  config.runtime.limits = clampLimits(config.runtime.limits)
  if (config.runtime.limits.minIntervalMs > 0 && config.runtime.limits.minIntervalMs < 1000) {
    warn('runtime.limits.minIntervalMs', '发送间隔低于 1000ms 可能提高平台风控概率')
  }

  // R5 部署模式（D1 修正：本期只允许浏览器 CDP，不存在协议通道开关）
  if (!DEPLOY_MODES.has(config.channel.browser.deployMode)) {
    err('channel.browser.deployMode', `非法部署模式 ${config.channel.browser.deployMode}`)
  }
  if (config.channel.browser.deployMode === 'remote-cdp') {
    if (!/^https?:\/\//.test(config.channel.browser.cdpEndpoint)) {
      err('channel.browser.cdpEndpoint', 'remote-cdp 模式必须提供 http(s):// 形式的 CDP 端点')
    }
  }
  if (config.channel.browser.passiveListen !== true) {
    warn('channel.browser.passiveListen', '关闭被动监听后只能靠 DOM/轮询，实时性会下降')
  }

  // R6 记忆检索参数
  config.memory.bm25.k1 = clamp('memory.bm25.k1', config.memory.bm25.k1, 0.1, 3)
  config.memory.bm25.b = clamp('memory.bm25.b', config.memory.bm25.b, 0, 1)

  // R7 媒体上限
  config.media.framesPerBatch = Math.floor(clamp('media.framesPerBatch', config.media.framesPerBatch, 1, 4))
  config.media.maxFrameBytes = Math.floor(
    clamp('media.maxFrameBytes', config.media.maxFrameBytes, 64_000, 2_000_000),
  )
  config.media.maxFrameEdge = Math.floor(clamp('media.maxFrameEdge', config.media.maxFrameEdge, 256, 2048))
  config.media.defaultFps = clamp('media.defaultFps', config.media.defaultFps, 0.1, 5)

  // R8 黑白名单冲突
  const conflicts = (path: string, white: string[], black: string[]) => {
    const both = white.filter((x) => black.includes(x))
    if (both.length) err(path, `同时出现在白名单与黑名单：${both.join(', ')}`)
  }
  conflicts('features.privateMessage.whitelist/blacklist', config.features.privateMessage.whitelist, config.features.privateMessage.blacklist)
  conflicts('features.group.whitelist/blacklist', config.features.group.whitelist, config.features.group.blacklist)
  conflicts('features.otherWorks.authorWhitelist/authorBlacklist', config.features.otherWorks.authorWhitelist, config.features.otherWorks.authorBlacklist)
  conflicts('features.creatorWatch.workWhitelist/workBlacklist', config.features.creatorWatch.workWhitelist, config.features.creatorWatch.workBlacklist)

  // R9 账号身份
  const { owner, avatar, trustedUsers } = config.accounts
  for (const [path, uid] of [
    ['accounts.owner.uid', owner.uid],
    ['accounts.avatar.uid', avatar.uid],
  ] as const) {
    if (uid && !NUMERIC_UID.test(uid)) err(path, '必须是纯数字的稳定用户 ID（不接受昵称或 sec_uid）')
  }
  if (owner.uid && avatar.uid && owner.uid === avatar.uid) {
    err('accounts', '主人账号与机器人账号不能是同一个 UID')
  }
  const seen = new Set<string>()
  for (const [i, u] of trustedUsers.entries()) {
    if (!u.uid || !NUMERIC_UID.test(u.uid)) err(`accounts.trustedUsers[${i}].uid`, '必须是纯数字 UID')
    if (u.uid === avatar.uid) err(`accounts.trustedUsers[${i}].uid`, '机器人账号不能同时是管理员')
    if (seen.has(u.uid)) err(`accounts.trustedUsers[${i}].uid`, '重复的授权用户')
    seen.add(u.uid)
  }

  // R10 作品/联系人覆盖表引用完整性
  for (const [i, w] of config.works.entries()) {
    if (!w.id) err(`works[${i}].id`, '作品 ID 不能为空')
    if (w.mode && !FEATURE_MODES.has(w.mode)) err(`works[${i}].mode`, `非法模式 ${w.mode}`)
  }
  for (const [i, c] of config.contacts.entries()) {
    if (!c.uid || !NUMERIC_UID.test(c.uid)) err(`contacts[${i}].uid`, '必须是纯数字 UID')
  }

  return { ok: errors.length === 0, errors, warnings, config }
}
