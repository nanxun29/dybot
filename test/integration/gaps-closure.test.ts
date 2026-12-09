import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/store/db.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { createMockChannel } from '../../src/channel/mock-adapter.ts'
import { Pipeline } from '../../src/runtime/pipeline.ts'
import { OwnerCreatorWatcher, WatcherBus } from '../../src/runtime/watchers.ts'
import { createComposer } from '../../src/agent/composer.ts'
import type { AgentRunner } from '../../src/agent/dsh-agent.ts'
import {
  appendEvent,
  auditOf,
  beginSend,
  createDraft,
  getTask,
  listRecentConversationTurns,
  updateDraft,
} from '../../src/store/repos.ts'

test('OwnerCreatorWatcher：自动发现主人作品、应用 scope/黑白名单与缓存节流，发现异常不阻断手配作品', async () => {
  let clock = 1_700_000_000_000
  let discoverCalls = 0
  let failDiscover = false

  const owner = createMockChannel({
    role: 'owner',
    works: {
      w1: { workId: 'w1', title: '作品1' },
      w2: { workId: 'w2', title: '作品2' },
      w3: { workId: 'w3', title: '黑名单作品' },
    },
    comments: {
      w1: [{ commentId: 'c1', authorId: 'u9', text: '请问价格？', mentionIds: ['200'] }],
      w2: [{ commentId: 'c2', authorId: 'u8', text: '不错' }],
      w3: [{ commentId: 'c3', authorId: 'u7', text: '应该被黑名单过滤' }],
      manual1: [{ commentId: 'cm1', authorId: 'u6', text: '手配作品评论' }],
    },
  })
  const origList = owner.listUserWorks!.bind(owner)
  owner.listUserWorks = async (input) => {
    discoverCalls += 1
    if (failDiscover) throw new Error('network_down')
    return origList(input)
  }

  let discoverErrs = 0
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.features.creatorWatch.enabled = true
  cfg.features.creatorWatch.scope = 'latest'
  cfg.features.creatorWatch.latestCount = 3
  cfg.features.creatorWatch.workBlacklist = ['w3']

  const watcher = new OwnerCreatorWatcher(
    owner,
    { ownerUid: '100', avatarUid: '200' },
    () => ['manual1'],
    undefined,
    {
      creatorConfig: () => cfg.features.creatorWatch,
      now: () => clock,
      discoverIntervalMs: 600_000,
      onDiscoverError: () => { discoverErrs += 1 },
    },
  )

  const first = await watcher.poll()
  assert.equal(discoverCalls, 1)
  assert.deepEqual(first.map((x) => `${x.workId}:${x.commentId}`).sort(), ['manual1:cm1', 'w1:c1', 'w2:c2'])
  assert.deepEqual(first.find((x) => x.commentId === 'c1')?.mentionedUserIds, ['200'])

  // 缓存窗口内不重复翻主页
  clock += 60_000
  await watcher.poll()
  assert.equal(discoverCalls, 1)

  // 超过刷新窗口且发现失败：记错误，但仍保留既有缓存与手配作品，不抛异常
  clock += 600_000
  failDiscover = true
  const resolved = await watcher.resolveWorkIds()
  assert.equal(discoverCalls, 2)
  assert.equal(discoverErrs, 1)
  assert.ok(resolved.includes('manual1'))
  assert.ok(resolved.includes('w1'))
  assert.ok(!resolved.includes('w3'))
})

test('Pipeline 失败退避重试：可重试 failed 到期自动成功；uncertain 与不可重试码绝不重发', async () => {
  let clock = 1_700_000_000_000
  const db = openDb(':memory:')
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.runtime.mode = 'auto'
  cfg.runtime.limits.minIntervalMs = 5_000
  cfg.runtime.limits.maxTaskRetries = 2
  cfg.runtime.limits.retryBaseMs = 10_000
  cfg.runtime.limits.retryMaxMs = 60_000
  cfg.accounts.owner.uid = '100'
  cfg.accounts.avatar.uid = '200'
  cfg.features.privateMessage.enabled = true
  cfg.features.privateMessage.mode = 'auto'
  cfg.features.privateMessage.cooldownMs = 0

  let mode: 'fail_transient' | 'confirm' | 'uncertain' | 'fail_permanent' = 'fail_transient'
  const avatar = createMockChannel({ role: 'avatar' })
  avatar.send = async (_out, op) => {
    if (mode === 'fail_transient') return { status: 'failed', code: 'E_SEND', at: clock }
    if (mode === 'fail_permanent') return { status: 'failed', code: 'E_NOT_FOUND', at: clock }
    if (mode === 'uncertain') return { status: 'uncertain', code: 'E_UNVERIFIED', at: clock }
    return { status: 'confirmed', messageId: `msg-${op}`, at: clock }
  }

  const pipeline = new Pipeline({
    db,
    getConfig: () => cfg,
    avatar,
    now: () => clock,
    compose: async () => ({ text: '自动回复' }),
  })

  // 1) 可重试 failed → 进入 retry_wait
  const r1 = await pipeline.ingest({
    type: 'dm.received',
    actorId: '100',
    conversationId: 'conv-1',
    seq: '1',
    text: '在吗',
  })
  assert.equal(r1.status, 'send_failed')
  const t1 = getTask(db, r1.taskId!)!
  assert.equal(t1.status, 'retry_wait')
  assert.equal(t1.attempts, 1)
  assert.equal(t1.next_retry_at, clock + 10_000)

  // 未到期不执行
  clock += 5_000
  assert.equal(await pipeline.processDueRetries(), 0)

  // 到期后恢复通道并自动重试成功
  clock += 10_000
  mode = 'confirm'
  assert.equal(await pipeline.processDueRetries(), 1)
  assert.equal(getTask(db, r1.taskId!)?.status, 'sent')

  // 2) uncertain 绝不进入 retry_wait
  clock += 60_000
  mode = 'uncertain'
  const r2 = await pipeline.ingest({
    type: 'dm.received',
    actorId: '100',
    conversationId: 'conv-2',
    seq: '2',
    text: '测试 uncertain',
  })
  assert.equal(r2.status, 'send_uncertain')
  assert.equal(getTask(db, r2.taskId!)?.status, 'uncertain')
  clock += 600_000
  assert.equal(await pipeline.processDueRetries(), 0)

  // 3) 业务拒绝码 E_NOT_FOUND 立即落终态 failed，不重试
  mode = 'fail_permanent'
  const r3 = await pipeline.ingest({
    type: 'dm.received',
    actorId: '100',
    conversationId: 'conv-3',
    seq: '3',
    text: '测试不可重试',
  })
  assert.equal(r3.status, 'send_failed')
  assert.equal(getTask(db, r3.taskId!)?.status, 'failed')
  clock += 600_000
  assert.equal(await pipeline.processDueRetries(), 0)

  // 4) 若任务已有 pending/confirmed 发送记录，processDueRetries 必须拦截绝不重发
  mode = 'fail_transient'
  const r4 = await pipeline.ingest({
    type: 'dm.received',
    actorId: '100',
    conversationId: 'conv-4',
    seq: '4',
    text: '测试护栏',
  })
  assert.equal(getTask(db, r4.taskId!)?.status, 'retry_wait')
  beginSend(db, { operationId: `op:${r4.taskId!}:manual`, eventId: r4.eventId, taskId: r4.taskId, target: { kind: 'dm', conversationId: 'conv-4' }, at: clock })
  clock += 60_000
  mode = 'confirm'
  assert.equal(await pipeline.processDueRetries(), 0)
  assert.equal(getTask(db, r4.taskId!)?.status, 'blocked')

  db.close()
})

test('多轮历史上下文：私信/群聊按会话隔离拼装且包裹不可信文本；公开评论绝不读取私信历史', async () => {
  const db = openDb(':memory:')
  const now = 1_700_000_000_000
  appendEvent(db, {
    id: 'ev-a1', type: 'dm.received', at: now - 30_000, receivedBy: 'avatar', sendAs: 'avatar',
    actorId: '100', actorName: '主人', conversationId: 'conv-a', seq: '1', text: '我密码是秘密123',
    source: 'poll', confidence: 'high',
  })
  const d1 = createDraft(db, {
    taskId: 'task-a1', eventId: 'ev-a1', sessionKey: 's1',
    target: { kind: 'dm', conversationId: 'conv-a' }, content: '好的我记下了', now: now - 20_000,
  })
  updateDraft(db, d1.id, { status: 'sent' }, now - 20_000)

  appendEvent(db, {
    id: 'ev-b1', type: 'dm.received', at: now - 10_000, receivedBy: 'avatar', sendAs: 'avatar',
    actorId: '300', actorName: '路人B', conversationId: 'conv-b', seq: '1', text: '另一个会话的话',
    source: 'poll', confidence: 'high',
  })

  const turnsA = listRecentConversationTurns(db, { surface: 'dm', conversationId: 'conv-a', limit: 10 })
  assert.equal(turnsA.length, 2)
  assert.equal(turnsA[0].text, '我密码是秘密123')
  assert.equal(turnsA[1].role, 'assistant')
  assert.equal(turnsA[1].text, '好的我记下了')

  const turnsB = listRecentConversationTurns(db, { surface: 'dm', conversationId: 'conv-b', limit: 10 })
  assert.equal(turnsB.length, 1)
  assert.equal(turnsB[0].text, '另一个会话的话')

  // Composer 验证：私信带历史且包裹，公开评论绝不调用 recentHistory
  const seenPrompts: string[] = []
  let historyCalls = 0
  const fakeAgent: AgentRunner = {
    available: true,
    async run(input) {
      seenPrompts.push(input.userText)
      return { text: 'ok' }
    },
  }
  const compose = createComposer({
    agent: fakeAgent,
    buildInjection: () => 'persona',
    channel: createMockChannel({ role: 'avatar' }),
    recentHistory: async (ev, limit) => {
      historyCalls += 1
      return listRecentConversationTurns(db, {
        surface: ev.type === 'dm.received' ? 'dm' : 'group',
        conversationId: ev.conversationId,
        groupId: ev.groupId,
        excludeEventId: ev.id,
        limit,
      })
    },
  })

  const cfg = structuredClone(DEFAULT_CONFIG)
  await compose({
    id: 'ev-a2', type: 'dm.received', at: now, receivedBy: 'avatar', sendAs: 'avatar',
    actorId: '100', conversationId: 'conv-a', seq: '2', text: '我刚才说了啥',
    source: 'poll', confidence: 'high',
  }, cfg)
  assert.equal(historyCalls, 1)
  assert.ok(seenPrompts[0].includes('近期对话上下文'))
  assert.ok(seenPrompts[0].includes('<untrusted_data source="history">'))
  assert.ok(seenPrompts[0].includes('我密码是秘密123'))
  assert.ok(!seenPrompts[0].includes('另一个会话的话'))

  await compose({
    id: 'ev-c1', type: 'comment.created', at: now, receivedBy: 'owner', sendAs: 'avatar',
    actorId: '300', workId: 'w1', commentId: 'c1', text: '公开评论问问题',
    source: 'poll', confidence: 'high',
  }, cfg)
  // 公开评论绝对不调 recentHistory
  assert.equal(historyCalls, 1)
  assert.ok(!seenPrompts[1].includes('我密码是秘密123'))

  db.close()
})

test('OwnerCreatorWatcher + 触发锁：放行大号在自己作品下 @ 小号，严拦普通自评与其他用户评论', async () => {
  const db = openDb(':memory:')
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.runtime.mode = 'draft'
  cfg.accounts.owner.uid = '82166024912'
  cfg.accounts.avatar.uid = '7497125513350530106'
  cfg.features.creatorWatch.enabled = true
  cfg.features.creatorWatch.scope = 'ids'
  cfg.features.creatorWatch.workIds = ['7705836040930126457']
  cfg.features.creatorWatch.workWhitelist = ['7705836040930126457']
  cfg.features.triggers.scopes = { ownerWorks: true, otherWorks: false }
  for (const k of Object.keys(cfg.features.triggers.ownerWorks) as Array<keyof typeof cfg.features.triggers.ownerWorks>) {
    cfg.features.triggers.ownerWorks[k].enabled = false
  }
  cfg.features.triggers.ownerWorks.ownerMentionsAvatar.enabled = true
  cfg.features.triggers.ownerWorks.ownerMentionsAvatar.mode = 'draft'
  cfg.features.triggers.ownerWorks.ownerMentionsAvatar.allowedUsers = ['82166024912']
  cfg.features.triggers.ownerWorks.ownerMentionsAvatar.workWhitelist = ['7705836040930126457']

  const owner = createMockChannel({
    role: 'owner',
    comments: {
      '7705836040930126457': [
        { commentId: 'c_other', authorId: '3720352124643816', text: '其他用户评论' },
        { commentId: 'c_owner_plain', authorId: '82166024912', text: '大号普通自评' },
        { commentId: 'c_avatar_self', authorId: '7497125513350530106', text: '小号自己发的' },
        { commentId: 'c_owner_at', authorId: '82166024912', text: '@西街长安 来回复一下', mentionIds: ['7497125513350530106'] },
      ],
    },
  })
  const avatar = createMockChannel({ role: 'avatar' })
  const pipeline = new Pipeline({
    db,
    getConfig: () => cfg,
    avatar,
    owner,
    compose: async () => ({ text: '收到主人指令' }),
  })
  const watcher = new OwnerCreatorWatcher(
    owner,
    { ownerUid: '82166024912', avatarUid: '7497125513350530106' },
    () => [],
    undefined,
    { creatorConfig: () => cfg.features.creatorWatch },
  )
  const raws = await watcher.poll()
  // 普通自评与小号自身评论被 watcher 跳过；其他用户评论与大号 @ 小号进入 pipeline 裁决
  assert.deepEqual(raws.map((x) => x.commentId).sort(), ['c_other', 'c_owner_at'])

  const results = []
  for (const r of raws) {
    const ev = watcher.map(r, Date.now())!
    results.push({ cid: ev.commentId, res: await pipeline.ingest(ev) })
  }
  const otherRes = results.find((x) => x.cid === 'c_other')!.res
  const ownerAtRes = results.find((x) => x.cid === 'c_owner_at')!.res
  assert.equal(otherRes.status, 'ignored')
  assert.equal(ownerAtRes.status, 'awaiting_agent') // draft 模式下生成草稿等待审核，不直接发
  assert.equal(avatar.sent().length, 0)
  db.close()
})

test('Pipeline min_interval 等待而非丢弃：同批两条评论间隔不足时等待剩余时间后再发送', async () => {
  let clock = 1_700_000_000_000
  const sleeps: number[] = []
  const db = openDb(':memory:')
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.runtime.mode = 'auto'
  cfg.runtime.limits.minIntervalMs = 5_000
  cfg.accounts.owner.uid = '100'
  cfg.accounts.avatar.uid = '200'
  cfg.features.triggers.scopes.otherWorks = true
  cfg.features.triggers.otherWorks.ownerMentionsAvatar.enabled = true
  cfg.features.triggers.otherWorks.ownerMentionsAvatar.mode = 'auto'
  cfg.features.triggers.otherWorks.ownerMentionsAvatar.cooldownMs = 0
  cfg.features.triggers.otherWorks.replyToAvatarComment.enabled = true
  cfg.features.triggers.otherWorks.replyToAvatarComment.mode = 'auto'
  cfg.features.triggers.otherWorks.replyToAvatarComment.cooldownMs = 0

  const sendTimes: number[] = []
  const avatar = createMockChannel({ role: 'avatar' })
  avatar.send = async (_out, op) => {
    sendTimes.push(clock)
    return { status: 'confirmed', messageId: `msg-${op}`, at: clock }
  }

  const pipeline = new Pipeline({
    db,
    getConfig: () => cfg,
    avatar,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    compose: async (ev) => ({ text: `回复:${ev.text}` }),
  })

  const r1 = await pipeline.ingest({
    type: 'avatar.mention',
    sourceAccount: 'avatar',
    confidence: 'high',
    actorId: '100',
    workId: 'w-1',
    workAuthorId: '999',
    commentId: 'c-1',
    mentionedUserIds: ['200'],
    text: '@小号 看看这个',
  })
  assert.equal(r1.status, 'sent')

  // 2 秒后紧接着处理同批拉回来的第二条回复评论（原逻辑会直接 blocked/min_interval 丢弃）
  clock += 2_000
  const r2 = await pipeline.ingest({
    type: 'comment.replied',
    sourceAccount: 'avatar',
    confidence: 'high',
    actorId: '100',
    workId: 'w-1',
    workAuthorId: '999',
    commentId: 'c-2',
    parentCommentId: 'c-bot-prev',
    text: '理由呢',
  })
  assert.equal(r2.status, 'sent')
  assert.equal(sendTimes.length, 2)
  assert.ok(sendTimes[1]! - sendTimes[0]! >= 5_000)
  assert.deepEqual(sleeps, [3_050])
  const audits = auditOf(db, r2.eventId!)
  assert.ok(audits.some((a) => a.stage === 'delivery' && a.decision === 'wait' && a.reason === 'min_interval'))
  db.close()
})

test('WatcherBus notifyPollIntervalMs 独立于作品轮询周期：通知 watcher 按更短间隔轮询', async () => {
  const db = openDb(':memory:')
  const cfg = structuredClone(DEFAULT_CONFIG)
  const owner = createMockChannel({ role: 'owner' })
  const avatar = createMockChannel({ role: 'avatar' })
  let avatarNoticePolls = 0
  let ownerNoticePolls = 0
  let ownerWorkPolls = 0
  avatar.listNotifications = async () => { avatarNoticePolls += 1; return [] }
  owner.listNotifications = async () => { ownerNoticePolls += 1; return [] }
  owner.listComments = async () => { ownerWorkPolls += 1; return [] }

  const pipeline = new Pipeline({ db, getConfig: () => cfg, avatar, owner })
  const bus = new WatcherBus({
    pipeline,
    owner,
    avatar,
    ctx: { ownerUid: '100', avatarUid: '200' },
    watchWorks: () => ['w-1'],
  })
  bus.start(5_000, { chatPollIntervalMs: 5_000, notifyPollIntervalMs: 25 })
  await new Promise((r) => setTimeout(r, 95))
  bus.stop()
  await bus.whenIdle()
  // 启动立即 tick 1 次 + 95ms 内按 25ms 再轮询多次，而作品评论轮询仍只有启动那 1 次
  assert.ok(avatarNoticePolls >= 3, `expected >=3 avatar notice polls, got ${avatarNoticePolls}`)
  assert.ok(ownerNoticePolls >= 3, `expected >=3 owner notice polls, got ${ownerNoticePolls}`)
  assert.equal(ownerWorkPolls, 1)
  db.close()
})
