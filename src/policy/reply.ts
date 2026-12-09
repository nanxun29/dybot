import type { ReplyDecision, RunMode } from '../types.ts'
import type { DouyinConfig } from '../config/schema.ts'

export interface ReplyContext {
  mode: RunMode
  confidence: 'high' | 'low'
  /** 公开回复（评论/@）还是私域（私信/群） */
  isPublic: boolean
  /** 内容或场景是否敏感（隐私、商务、争议），由上游判定 */
  sensitive?: boolean
  /** 是否已达到连续对话轮数上限 */
  loopLimitReached?: boolean
}

/**
 * 回复策略：决定「生成到哪一步为止」。
 * 注意：这里只决定产出形态（草稿/待审/直接发），最终能否发出仍由 delivery 闸门决定。
 */
export function decideReply(ctx: ReplyContext, cfg: DouyinConfig): ReplyDecision {
  const { mode } = ctx

  if (mode === 'disabled') return { action: 'drop', reason: 'mode_disabled' }
  if (mode === 'observe') return { action: 'drop', reason: 'observe_only' }

  if (ctx.loopLimitReached && cfg.policy.preventReplyLoop) {
    return { action: 'drop', reason: 'reply_loop_limit' }
  }

  if (ctx.isPublic && ctx.confidence === 'low' && cfg.policy.rejectUncertainReplyTarget) {
    return { action: 'drop', reason: 'uncertain_target' }
  }

  if (ctx.sensitive && cfg.policy.requireApprovalForSensitive) {
    return { action: 'approval', reason: 'sensitive_requires_approval' }
  }

  if (mode === 'draft') return { action: 'draft', reason: 'mode_draft' }
  if (mode === 'approval') return { action: 'approval', reason: 'mode_approval' }

  // auto
  return { action: 'auto', reason: 'mode_auto' }
}
