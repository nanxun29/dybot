import type { Db } from '../store/db.ts'
import type { ChannelEvent, Outbound, SendReceipt, SendTarget } from '../types.ts'
import type { DouyinConfig, TriggerCondition } from '../config/schema.ts'
import type { DouyinChannel } from '../channel/contract.ts'
import type { StickerStore } from '../agent/stickers.ts'
import { bubbleDelayMs, parseReply } from '../agent/reply.ts'
import { primaryKey } from '../core/dedupe.ts'
import { relationOf } from '../config/merge.ts'
import { decideTrigger, resolveRule } from '../policy/trigger.ts'
import { decideReply } from '../policy/reply.ts'
import { gateDelivery, featureModeOf, isFeatureStillEnabled } from '../policy/delivery.ts'
import { sessionKeyFor } from './session-key.ts'
import { Scheduler } from './scheduler.ts'
import {
  appendEvent,
  beginSend,
  createDraft,
  settlePendingSends,
  countSendsForTargetSince,
  countSendsSince,
  getDraft,
  getTask,
  hasNonFailedSendForTask,
  lastSendAtForTarget,
  listDueRetryTasks,
  listQueuedTasks,
  scheduleTaskRetry,
  updateDraft,
  createTask,
  getEvent,
  getSend,
  lastSendAt,
  logAudit,
  recordSend,
  recoverTasks,
  setEventStatus,
  setTaskStatus,
  touchContact,
} from '../store/repos.ts'

export type IngestStatus =
  | 'ignored'
  | 'recorded'
  | 'awaiting_agent'
  | 'dropped'
  | 'no_target'
  | 'blocked'
  | 'sent'
  | 'send_failed'
  | 'send_uncertain'
  | 'duplicate_task'

export interface PipelineResult {
  status: IngestStatus
  reason: string
  eventId?: string
  taskId?: string
  receipt?: SendReceipt
}

/** compose 的结构化返回：既能给正文，也能明确说明为什么没给 */
export interface ComposeOutcome {
  text?: string
  reason?: string
  usedFrames?: number
}

export interface PipelineDeps {
  db: Db
  getConfig: () => DouyinConfig
  avatar: DouyinChannel
  owner?: DouyinChannel
  scheduler?: Scheduler
  now?: () => number
  signal?: AbortSignal
  /**
   * 生成回复正文。返回 undefined / 空串 → 任务停在 awaiting_agent。
   * 返回 `{reason}` 表示明确没生成（未接 Agent、Agent 跳过），会写进审计。
   */
  compose?: (event: ChannelEvent, cfg: DouyinConfig) => Promise<string | ComposeOutcome | undefined> | string | ComposeOutcome | undefined
  /** 内容是否敏感（隐私/商务/争议），默认不敏感 */
  isSensitive?: (event: ChannelEvent) => boolean
  /** 一轮处理结束后的钩子：记忆提取、档案/关系/情绪更新都挂这里 */
  onTurnComplete?: (input: { event: ChannelEvent; text: string; replied: boolean }) => void | Promise<void>
  /** 表情包库（可选：支持在私信/群聊中自主触发 <sticker:标签> 发送） */
  stickers?: StickerStore
  /** 多气泡间隔等待函数（单测可注入零延迟） */
  sleep?: (ms: number) => Promise<void>
}

const startOfDay = (now: number): number => {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 业务/安全拒绝类失败码：属于确定性拒绝，不应自动重试 */
const NON_RETRYABLE_SEND_CODES = new Set([
  'E_OWNER_READONLY',
  'E_TARGET_UNVERIFIED',
  'E_BAD_ARG',
  'E_CONFIRM_REQUIRED',
  'E_NOT_FOUND',
  'E_AMBIGUOUS',
  'E_STALE',
  'E_QUOTA',
  'E_DISABLED',
  'E_INPUT_NOT_EMPTY',
  'E_CHALLENGE_REQUIRED',
  'E_IM_RISK_8610',
  'E_CONVERSATION_CONTEXT_MISSING',
])

export class Pipeline {
  private stopped = false
  private active = new Set<Promise<unknown>>()
  private readonly sleepResolvers = new Set<() => void>()
  private mutualFriendsCache?: { at: number; set: Set<string> }
  private recovery?: Promise<{ requeued: number; executed: number }>
  private readonly db: Db
  private readonly deps: PipelineDeps
  private readonly scheduler: Scheduler
  private readonly now: () => number

  constructor(deps: PipelineDeps) {
    this.deps = deps
    this.db = deps.db
    this.scheduler = deps.scheduler ?? new Scheduler({ maxConcurrent: deps.getConfig().runtime.limits.maxConcurrentSessions })
    this.now = deps.now ?? (() => Date.now())
  }

  get busy(): boolean { return this.active.size > 0 }

  stop(): void {
    this.stopped = true
    for (const wake of this.sleepResolvers) wake()
    this.sleepResolvers.clear()
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopping || ms <= 0) return Promise.resolve()
    if (this.deps.sleep) return this.deps.sleep(ms)
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.sleepResolvers.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      this.sleepResolvers.add(done)
    })
  }

  async whenIdle(): Promise<void> {
    while (this.active.size) await Promise.allSettled([...this.active])
  }

  private track<T>(run: () => Promise<T>): Promise<T> {
    const task = Promise.resolve().then(run)
    this.active.add(task)
    void task.then(() => this.active.delete(task), () => this.active.delete(task))
    return task
  }

  private get stopping(): boolean { return this.stopped || Boolean(this.deps.signal?.aborted) }

  useChannels(next: { owner?: DouyinChannel; avatar?: DouyinChannel }): void {
    if (next.owner) this.deps.owner = next.owner
    if (next.avatar) {
      this.deps.avatar = next.avatar
      this.mutualFriendsCache = undefined
    }
  }

  private async isMutualFriend(uid?: string): Promise<boolean> {
    if (!uid || typeof this.deps.avatar.listMutualFriends !== 'function') return false
    const now = this.now()
    if (!this.mutualFriendsCache || now - this.mutualFriendsCache.at >= 5 * 60_000) {
      try {
        const uids = await this.deps.avatar.listMutualFriends()
        this.mutualFriendsCache = { at: now, set: new Set(uids) }
      } catch {
        if (!this.mutualFriendsCache) this.mutualFriendsCache = { at: now, set: new Set() }
      }
    }
    return this.mutualFriendsCache.set.has(uid)
  }

  /** 装配真实 Agent 后替换 composer（bootstrap 成功后调用） */
  setCompose(fn: PipelineDeps['compose']): void {
    this.deps.compose = fn
  }

  /**
   * 进程启动时调用：把中断的任务重新排队**并执行**。
   * 只 requeue 不执行等于没恢复——重启后任务会永远躺在 queued 里。
   */
  resumeAndRun(): Promise<{ requeued: number; executed: number }> {
    if (this.stopping) return Promise.resolve({ requeued: 0, executed: 0 })
    if (this.recovery) return this.recovery
    const task = this.track(() => this.runRecovery())
    this.recovery = task
    void task.then(() => { this.recovery = undefined }, () => { this.recovery = undefined })
    return task
  }

  private async runRecovery(): Promise<{ requeued: number; executed: number }> {
    if (this.stopping) return { requeued: 0, executed: 0 }
    const requeued = this.resume()
    // No composer: keep queued tasks recoverable instead of consuming them.
    if (!this.deps.compose) {
      this.audit({ stage: 'recovery', decision: 'awaiting_agent', reason: 'composer_not_ready', at: this.now() })
      return { requeued, executed: 0 }
    }
    this.db.prepare("UPDATE tasks SET status = 'queued', updated_at = ? WHERE status = 'awaiting_agent' AND reason = 'composer_not_ready'").run(this.now())
    const pending = listQueuedTasks(this.db)
    let executed = 0
    for (const t of pending) {
      if (this.stopping) break
      // 幂等由 op:<taskId> 的发送记录兜底：重复执行会在闸门处被 duplicate_operation 拦下
      const res = await this.scheduler.run(t.session_key, () =>
        this.execute(t.id, t.event_id, t.session_key, t.condition as TriggerCondition | undefined),
      )
      executed += 1
      this.audit({
        stage: 'recovery',
        eventId: t.event_id,
        taskId: t.id,
        decision: 'resumed',
        reason: res.reason,
        at: this.now(),
      })
    }
    return { requeued, executed }
  }

  /** 执行已到期的明确失败重试任务（uncertain 绝不会进入 retry_wait） */
  processDueRetries(): Promise<number> {
    if (this.stopping || !this.deps.compose) return Promise.resolve(0)
    return this.track(async () => {
      const due = listDueRetryTasks(this.db, this.now())
      let executed = 0
      for (const t of due) {
        if (this.stopping) break
        if (hasNonFailedSendForTask(this.db, t.id)) {
          setTaskStatus(this.db, t.id, 'blocked', 'non_failed_send_exists', this.now())
          this.audit({ stage: 'retry', eventId: t.event_id, taskId: t.id, decision: 'blocked', reason: 'non_failed_send_exists', at: this.now() })
          continue
        }
        const res = await this.scheduler.run(t.session_key, () =>
          this.execute(t.id, t.event_id, t.session_key, t.condition as TriggerCondition | undefined),
        )
        executed += 1
        this.audit({
          stage: 'retry',
          eventId: t.event_id,
          taskId: t.id,
          decision: 'retried',
          reason: res.reason,
          detail: { attempts: t.attempts },
          at: this.now(),
        })
      }
      return executed
    })
  }

  /** 进程启动时调用：把中断的任务重新排队 */
  resume(): number {
    const n = recoverTasks(this.db, this.now())
    const settled = settlePendingSends(this.db, this.now())
    if (settled > 0) {
      this.audit({ stage: 'recovery', decision: 'uncertain', reason: `${settled} 条发送在崩溃前未拿到回执，标记 uncertain（不自动重发）`, at: this.now() })
    }
    if (n > 0) {
      this.audit({ stage: 'recovery', decision: 'requeue', reason: `${n} 个任务从 running 恢复到 queued`, at: this.now() })
    }
    return n
  }

  private audit(entry: Parameters<typeof logAudit>[1]): void {
    logAudit(this.db, entry)
  }

  /** 事件入口。返回结果便于测试断言；生产可 fire-and-forget。 */
  ingest(input: Partial<ChannelEvent> & Pick<ChannelEvent, 'type'>): Promise<PipelineResult> {
    if (this.stopping) return Promise.resolve({ status: 'blocked', reason: 'runtime_disposed' })
    return this.track(() => this.ingestActive(input))
  }

  private async ingestActive(input: Partial<ChannelEvent> & Pick<ChannelEvent, 'type'>): Promise<PipelineResult> {
    if (this.stopping) return { status: 'blocked', reason: 'runtime_disposed' }
    const cfg = this.deps.getConfig()
    const at = input.at ?? this.now()
    const actorId = input.actorId
    const hintedFriend = input.actorRelation === 'friend'
    const baseRelation =
      input.actorRelation && input.actorRelation !== 'friend'
        ? input.actorRelation
        : relationOf(cfg, actorId, { isMutualFriend: hintedFriend })
    const relation =
      baseRelation === 'stranger' && actorId && (await this.isMutualFriend(actorId))
        ? 'friend'
        : baseRelation
    const isCommentLike =
      input.type === 'comment.created' ||
      input.type === 'owner.mention' ||
      input.type === 'avatar.mention' ||
      input.type === 'comment.replied' ||
      input.type === 'owner.comment.replied'

    const event: ChannelEvent = {
      id: 'pending',
      at,
      receivedBy: input.receivedBy ?? 'avatar',
      // 决策 D2：Owner 只读，任何事件最终都由 Avatar 执行
      sendAs: 'avatar',
      type: input.type,
      actorId,
      actorRelation: relation,
      actorName: input.actorName,
      workId: input.workId,
      workAuthorId: input.workAuthorId,
      threadId: input.threadId,
      commentId: input.commentId,
      parentCommentId: input.parentCommentId,
      replyTargetId: input.replyTargetId,
      groupId: input.groupId,
      conversationId: input.conversationId,
      seq: input.seq,
      text: input.text,
      mentionedUserIds: input.mentionedUserIds,
      media: input.media,
      attachments: input.attachments,
      source: input.source ?? 'ws',
      // 公开评论类默认低可信，除非上游给了定位依据
      confidence: input.confidence ?? (isCommentLike ? 'low' : 'high'),
      locator: input.locator,
    }
    event.id = primaryKey(event)

    const appended = appendEvent(this.db, event)
    const stored = appended.event

    if (!appended.isNew) {
      this.audit({
        stage: 'dedupe',
        eventId: stored.id,
        decision: 'merged',
        reason: `命中 ${appended.matchedKey ?? 'unknown'}`,
        detail: { filled: appended.filled },
        at: this.now(),
      })
    }

    if (actorId) touchContact(this.db, actorId, relation, at, event.actorName)

    const trigger = decideTrigger(stored, cfg)
    this.audit({
      stage: 'trigger',
      eventId: stored.id,
      decision: trigger.allow ? `allow:${trigger.intent}` : 'deny',
      reason: trigger.reason,
      detail: { feature: trigger.feature, mode: trigger.mode, triggerId: trigger.triggerId },
      at: this.now(),
    })

    if (!trigger.allow) {
      setEventStatus(this.db, stored.id, 'ignored')
      return { status: 'ignored', reason: trigger.reason, eventId: stored.id }
    }

    if (trigger.intent === 'record') {
      setEventStatus(this.db, stored.id, 'recorded')
      return { status: 'recorded', reason: trigger.reason, eventId: stored.id }
    }

    const sessionKey = sessionKeyFor(stored, cfg)
    const { task, isNew } = createTask(this.db, {
      eventId: stored.id,
      sessionKey,
      intent: trigger.intent,
      mode: trigger.mode,
      replyTargetId: stored.replyTargetId ?? stored.commentId,
      condition: trigger.condition,
      now: this.now(),
    })

    if (!isNew) {
      return { status: 'duplicate_task', reason: 'task_exists', eventId: stored.id, taskId: task.id }
    }

    this.audit({
      stage: 'route',
      eventId: stored.id,
      taskId: task.id,
      decision: 'enqueued',
      reason: sessionKey,
      at: this.now(),
    })

    return this.scheduler.run(sessionKey, () => this.execute(task.id, stored.id, sessionKey, trigger.condition))
  }

  /** 执行一个任务：回复决策 → 闸门 → 发送 */
  private async execute(taskId: string, eventId: string, sessionKey: string, condition?: TriggerCondition): Promise<PipelineResult> {
    if (this.stopping) return { status: 'blocked', reason: 'runtime_disposed', eventId, taskId }
    const cfg = this.deps.getConfig()
    const stored = this.requireEvent(eventId)

    const composed = await this.deps.compose?.(stored, cfg)
    if (this.stopping) return { status: 'blocked', reason: 'runtime_disposed', eventId, taskId }
    const text = typeof composed === 'string' ? composed : composed?.text
    if (!text) {
      const reason =
        typeof composed === 'object' && composed?.reason
          ? composed.reason
          : this.deps.compose
            ? 'empty_completion'
            : 'composer_not_ready'
      setTaskStatus(this.db, taskId, 'awaiting_agent', reason, this.now())
      this.audit({ stage: 'reply', eventId, taskId, decision: 'awaiting_agent', reason, at: this.now() })
      return { status: 'awaiting_agent', reason, eventId, taskId }
    }
    if (typeof composed === 'object' && composed?.usedFrames !== undefined) {
      this.audit({
        stage: 'reply',
        eventId,
        taskId,
        decision: 'composed',
        reason: `frames=${composed.usedFrames}`,
        at: this.now(),
      })
    }

    const mode = featureModeOf(cfg, stored, condition)
    const sensitive = this.deps.isSensitive?.(stored) ?? false
    const reply = decideReply(
      {
        mode,
        confidence: stored.confidence,
        isPublic: stored.type !== 'dm.received' && stored.type !== 'group.received' && stored.type !== 'group.mention',
        sensitive,
      },
      cfg,
    )
    this.audit({ stage: 'reply', eventId, taskId, decision: reply.action, reason: reply.reason, at: this.now() })

    if (reply.action === 'drop') {
      setTaskStatus(this.db, taskId, 'dropped', reply.reason, this.now())
      return { status: 'dropped', reason: reply.reason, eventId, taskId }
    }
    if (reply.action === 'draft' || reply.action === 'approval') {
      const target = this.buildTarget(stored)
      // 草稿必须持久化：只记状态不给内容，等于没有审核能力
      createDraft(this.db, {
        taskId,
        eventId,
        sessionKey,
        target,
        content: text,
        reason: reply.reason,
        now: this.now(),
      })
      setTaskStatus(this.db, taskId, reply.action, reply.reason, this.now())
      return { status: 'awaiting_agent', reason: reply.reason, eventId, taskId }
    }

    const target = this.buildTarget(stored)
    if (!target) {
      setTaskStatus(this.db, taskId, 'blocked', 'no_target', this.now())
      this.audit({ stage: 'delivery', eventId, taskId, decision: 'blocked', reason: 'no_target', at: this.now() })
      return { status: 'no_target', reason: 'no_target', eventId, taskId }
    }

    const taskRow = getTask(this.db, taskId)
    const attemptIndex = taskRow?.attempts ?? 0
    const operationId = attemptIndex > 0 ? `op:${taskId}:r${attemptIndex}` : `op:${taskId}`
    const targetKey = target.kind === 'comment' ? `${target.workId}:${target.commentId}` : target.kind === 'dm' ? target.conversationId : target.groupId
    const MAX_MIN_INTERVAL_WAIT_MS = 60_000
    const MAX_MIN_INTERVAL_WAITS = 6
    const evalGate = () => {
      const currentCfg = this.deps.getConfig()
      const currentNow = this.now()
      const lastAt = lastSendAt(this.db)
      const existing = getSend(this.db, operationId)
      const nonFailedExists = hasNonFailedSendForTask(this.db, taskId)
      const result = gateDelivery({
        event: stored,
        cfg: currentCfg,
        sendAs: stored.sendAs,
        target,
        mode,
        featureEnabled: isFeatureStillEnabled(currentCfg, stored, condition),
        condition,
        rule: resolveRule(currentCfg, condition, stored.workAuthorId),
        now: currentNow,
        stats: {
          sendsToday: countSendsSince(this.db, startOfDay(currentNow)),
          lastSendAt: lastAt,
          duplicateOperation: Boolean(existing) || nonFailedExists,
          sendsToTargetLastHour: countSendsForTargetSince(this.db, targetKey, currentNow - 3_600_000),
          lastSendToTargetAt: lastSendAtForTarget(this.db, targetKey),
        },
      })
      return { cfg: currentCfg, now: currentNow, lastAt, gate: result }
    }

    let gateState = evalGate()
    for (let waited = 0; !gateState.gate.allow && gateState.gate.reason === 'min_interval' && waited < MAX_MIN_INTERVAL_WAITS; waited += 1) {
      if (this.stopping) break
      const remaining =
        gateState.lastAt !== undefined
          ? Math.max(0, gateState.cfg.runtime.limits.minIntervalMs - (gateState.now - gateState.lastAt))
          : 0
      if (remaining <= 0 || remaining > MAX_MIN_INTERVAL_WAIT_MS) break
      this.audit({
        stage: 'delivery',
        eventId,
        taskId,
        decision: 'wait',
        reason: 'min_interval',
        detail: { waitMs: remaining, attempt: waited + 1 },
        at: gateState.now,
      })
      await this.sleep(remaining + 50)
      if (this.stopping) {
        const stopAt = this.now()
        setTaskStatus(this.db, taskId, 'blocked', 'runtime_disposed', stopAt)
        this.audit({ stage: 'delivery', eventId, taskId, decision: 'blocked', reason: 'runtime_disposed', at: stopAt })
        return { status: 'blocked', reason: 'runtime_disposed', eventId, taskId }
      }
      const next = evalGate()
      // 固定时钟（单测未推进 now）时退出循环，避免空转
      if (next.now <= gateState.now) {
        gateState = next
        break
      }
      gateState = next
    }

    const { now, gate } = gateState
    if (!gate.allow) {
      setTaskStatus(this.db, taskId, 'blocked', gate.reason, now)
      this.audit({ stage: 'delivery', eventId, taskId, decision: 'blocked', reason: gate.reason, at: now })
      return { status: 'blocked', reason: gate.reason, eventId, taskId }
    }

    const parsed = parseReply(text, target.kind)
    if (parsed.silent || !parsed.items.length) {
      setTaskStatus(this.db, taskId, 'dropped', 'agent_silent', now)
      this.audit({ stage: 'reply', eventId, taskId, decision: 'dropped', reason: 'agent_silent', at: now })
      return { status: 'dropped', reason: 'agent_silent', eventId, taskId }
    }

    const sendSteps: Array<{ outbound: Outbound; stickerMd5?: string; summaryText?: string }> = []
    for (const item of parsed.items) {
      if (item.kind === 'text') {
        sendSteps.push({ outbound: { target, content: item.value }, summaryText: item.value })
      } else if (item.kind === 'sticker' && target.kind !== 'comment' && this.deps.stickers) {
        const hit = this.deps.stickers.match(item.value)
        if (!hit) continue
        const dataBase64 = this.deps.stickers.readBase64(hit)
        if (!hit.stickerMeta && !dataBase64) continue
        sendSteps.push({
          outbound: {
            target,
            content: '',
            media: {
              kind: 'sticker',
              mime: hit.mime,
              filename: hit.name,
              gif: hit.mime === 'image/gif',
              ...(dataBase64 ? { base64: dataBase64 } : {}),
              ...(hit.stickerMeta ? { stickerMeta: hit.stickerMeta } : {}),
            },
          },
          stickerMd5: hit.md5,
          summaryText: `[表情:${hit.name}]`,
        })
      }
    }
    if (!sendSteps.length) {
      setTaskStatus(this.db, taskId, 'dropped', 'no_sendable_items', now)
      this.audit({ stage: 'reply', eventId, taskId, decision: 'dropped', reason: 'no_sendable_items', at: now })
      return { status: 'dropped', reason: 'no_sendable_items', eventId, taskId }
    }

    setTaskStatus(this.db, taskId, 'running', undefined, now)
    // 先记 pending 再发：崩溃/断网后据此判定 uncertain，避免重复发送
    beginSend(this.db, { operationId, eventId, taskId, target, at: now })
    let receipt: SendReceipt = { status: 'failed', code: 'E_SEND', at: this.now() }
    let sentAny = false
    const sentTexts: string[] = []
    for (let i = 0; i < sendSteps.length; i += 1) {
      if (i > 0) {
        if (this.stopping) break
        const nextText = sendSteps[i]?.outbound.content ?? ''
        const waitMs = sendSteps[i]?.stickerMd5 ? 500 : bubbleDelayMs(nextText)
        if (waitMs > 0) await this.sleep(waitMs)
        if (this.stopping) break
      }
      const step = sendSteps[i]
      const stepOpId = i === 0 ? operationId : `${operationId}:b${i}`
      let stepReceipt: SendReceipt
      try {
        stepReceipt = await this.deps.avatar.send(step.outbound, stepOpId)
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'E_SEND'
        stepReceipt = { status: 'failed', code, at: this.now() }
      }
      if (stepReceipt.status === 'confirmed') {
        sentAny = true
        receipt = stepReceipt
        if (step.stickerMd5) this.deps.stickers?.markUsed(step.stickerMd5)
        if (step.summaryText) sentTexts.push(step.summaryText)
      } else {
        // 第一条失败直接记录失败；后续气泡/表情失败保留已发出的 confirmed 状态并写入审计
        if (!sentAny) {
          receipt = stepReceipt
        } else {
          this.audit({
            stage: 'send',
            eventId,
            taskId,
            decision: `bubble_${stepReceipt.status}`,
            reason: stepReceipt.code,
            detail: { step: i, target },
            at: this.now(),
          })
        }
        break
      }
    }

    recordSend(this.db, { operationId, eventId, taskId, target, receipt })
    this.audit({
      stage: 'send',
      eventId,
      taskId,
      decision: receipt.status,
      reason: receipt.code,
      detail: { target, bubbles: sendSteps.length },
      at: this.now(),
    })

    if (receipt.status === 'confirmed') {
      setTaskStatus(this.db, taskId, 'sent', undefined, this.now())
      setEventStatus(this.db, eventId, 'handled')
      await this.deps.onTurnComplete?.({ event: stored, text: sentTexts.join('\n') || text, replied: true })
      return { status: 'sent', reason: 'confirmed', eventId, taskId, receipt }
    }

    const doneAt = this.now()
    if (receipt.status === 'failed') {
      const code = receipt.code ?? 'E_SEND'
      const maxRetries = cfg.runtime.limits.maxTaskRetries ?? 3
      const nextAttempts = attemptIndex + 1
      if (maxRetries > 0 && nextAttempts <= maxRetries && !NON_RETRYABLE_SEND_CODES.has(code)) {
        const baseMs = cfg.runtime.limits.retryBaseMs ?? 30_000
        const maxMs = cfg.runtime.limits.retryMaxMs ?? 600_000
        const delay = Math.min(maxMs, baseMs * 2 ** attemptIndex)
        scheduleTaskRetry(this.db, taskId, { attempts: nextAttempts, nextRetryAt: doneAt + delay, error: code, now: doneAt })
        this.audit({
          stage: 'retry',
          eventId,
          taskId,
          decision: 'scheduled',
          reason: `${code} (attempt ${nextAttempts}/${maxRetries}, delay=${delay}ms)`,
          detail: { attempts: nextAttempts, nextRetryAt: doneAt + delay },
          at: doneAt,
        })
        return { status: 'send_failed', reason: code, eventId, taskId, receipt }
      }
      setTaskStatus(this.db, taskId, 'failed', code, doneAt)
      return { status: 'send_failed', reason: code, eventId, taskId, receipt }
    }

    // uncertain 严禁自动重试，直接落终态等待人工确认
    setTaskStatus(this.db, taskId, 'uncertain', receipt.code, doneAt)
    return { status: 'send_uncertain', reason: receipt.code ?? receipt.status, eventId, taskId, receipt }
  }

  /**
   * 人工批准草稿后的真实发送。
   *
   * 关键点：**重新走一遍闸门**（不信任草稿生成时的判断），
   * 且用独立的 operationId（`draft:<id>`），与原任务的 `op:<taskId>` 互不覆盖。
   */
  sendDraft(draftId: string): Promise<PipelineResult> {
    if (this.stopping) return Promise.resolve({ status: 'blocked', reason: 'runtime_disposed' })
    return this.track(() => this.sendDraftActive(draftId))
  }

  private async sendDraftActive(draftId: string): Promise<PipelineResult> {
    if (this.stopping) return { status: 'blocked', reason: 'runtime_disposed' }
    const draft = getDraft(this.db, draftId)
    if (!draft) return { status: 'blocked', reason: 'draft_not_found' }
    if (draft.status !== 'approved') return { status: 'blocked', reason: `draft_status_${draft.status}` }

    const target = draft.target_json ? (JSON.parse(draft.target_json) as SendTarget) : undefined
    if (!target?.kind) return { status: 'no_target', reason: 'no_target' }

    let event: ChannelEvent | undefined
    try {
      event = draft.event_id ? this.requireEvent(draft.event_id) : undefined
    } catch {
      event = undefined
    }
    if (!event) return { status: 'blocked', reason: 'event_missing' }

    const targetKey = target.kind === 'comment' ? `${target.workId}:${target.commentId}` : target.kind === 'dm' ? target.conversationId : target.groupId
    const operationId = `draft:${draftId}`
    const evalDraftGate = () => {
      const currentCfg = this.deps.getConfig()
      const currentNow = this.now()
      const lastAt = lastSendAt(this.db)
      const existing = getSend(this.db, operationId)
      const result = gateDelivery({
        event,
        cfg: currentCfg,
        sendAs: event.sendAs,
        target,
        mode: 'approval',
        featureEnabled: isFeatureStillEnabled(currentCfg, event),
        now: currentNow,
        stats: {
          sendsToday: countSendsSince(this.db, startOfDay(currentNow)),
          lastSendAt: lastAt,
          duplicateOperation: Boolean(existing && !(existing.status === 'failed' && existing.code === 'E_INPUT_NOT_EMPTY')),
          sendsToTargetLastHour: countSendsForTargetSince(this.db, targetKey, currentNow - 3_600_000),
          lastSendToTargetAt: lastSendAtForTarget(this.db, targetKey),
        },
      })
      return { cfg: currentCfg, now: currentNow, lastAt, gate: result }
    }

    let draftGate = evalDraftGate()
    for (let waited = 0; !draftGate.gate.allow && draftGate.gate.reason === 'min_interval' && waited < 6; waited += 1) {
      if (this.stopping) break
      const remaining =
        draftGate.lastAt !== undefined
          ? Math.max(0, draftGate.cfg.runtime.limits.minIntervalMs - (draftGate.now - draftGate.lastAt))
          : 0
      if (remaining <= 0 || remaining > 60_000) break
      this.audit({
        stage: 'delivery',
        eventId: event.id,
        decision: 'wait',
        reason: 'draft:min_interval',
        detail: { waitMs: remaining, attempt: waited + 1 },
        at: draftGate.now,
      })
      await this.sleep(remaining + 50)
      if (this.stopping) return { status: 'blocked', reason: 'runtime_disposed', eventId: event.id }
      const next = evalDraftGate()
      if (next.now <= draftGate.now) {
        draftGate = next
        break
      }
      draftGate = next
    }

    const { now, gate } = draftGate
    if (!gate.allow) {
      this.audit({ stage: 'delivery', eventId: event.id, decision: 'blocked', reason: `draft:${gate.reason}`, at: now })
      return { status: 'blocked', reason: gate.reason, eventId: event.id }
    }

    beginSend(this.db, { operationId, eventId: event.id, taskId: draft.task_id, target, at: now })
    let receipt: SendReceipt
    try {
      receipt = await this.deps.avatar.send({ target, content: draft.content }, operationId)
    } catch (error) {
      receipt = { status: 'failed', code: (error as { code?: string }).code ?? 'E_SEND', at: this.now() }
    }
    recordSend(this.db, { operationId, eventId: event.id, taskId: draft.task_id, target, receipt })
    updateDraft(this.db, draftId, {
      status: receipt.status === 'confirmed' ? 'sent' : receipt.status === 'uncertain' ? 'uncertain' : 'send_failed',
      reason: receipt.code,
    })
    this.audit({
      stage: 'send',
      eventId: event.id,
      taskId: draft.task_id,
      decision: `draft_${receipt.status}`,
      reason: receipt.code,
      detail: { target },
      at: this.now(),
    })
    if (receipt.status === 'confirmed') {
      setEventStatus(this.db, event.id, 'handled')
      await this.deps.onTurnComplete?.({ event, text: draft.content, replied: true })
      return { status: 'sent', reason: 'confirmed', eventId: event.id, receipt }
    }
    return {
      status: receipt.status === 'uncertain' ? 'send_uncertain' : 'send_failed',
      reason: receipt.code ?? receipt.status,
      eventId: event.id,
      receipt,
    }
  }

  private buildTarget(e: ChannelEvent): SendTarget | undefined {
    if (e.type === 'dm.received') {
      if (!e.conversationId) return undefined
      return { kind: 'dm', conversationId: e.conversationId }
    }
    if (e.type === 'group.received' || e.type === 'group.mention') {
      if (!e.groupId) return undefined
      return { kind: 'group', groupId: e.groupId }
    }
    const workId = e.workId
    const commentId = e.replyTargetId ?? e.commentId
    if (!workId || !commentId) return undefined
    return { kind: 'comment', workId, commentId }
  }

  private requireEvent(eventId: string): ChannelEvent {
    const e = getEvent(this.db, eventId)
    if (!e) throw new Error(`事件不存在：${eventId}`)
    return e
  }
}
