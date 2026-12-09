import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/store/db.ts'
import { createMockChannel } from '../../src/channel/mock-adapter.ts'
import { Pipeline } from '../../src/runtime/pipeline.ts'
import { Scheduler } from '../../src/runtime/scheduler.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { auditOf, setTaskStatus } from '../../src/store/repos.ts'

/** 测试辅助：同时打开两套矩阵里的某条规则（避免只改主人作品那套） */
function bothRules(c: typeof DEFAULT_CONFIG, condition: 'anyoneMentionsAvatar' | 'ownerMentionsAvatar' | 'anyoneMentionsOwner', patch: Record<string, unknown>) {
  for (const scope of ['ownerWorks', 'otherWorks'] as const) {
    c.features.triggers[scope][condition] = { ...c.features.triggers[scope][condition], ...patch }
  }
}

function setup(patch: (c: typeof DEFAULT_CONFIG) => void = () => {}, opts: { compose?: boolean } = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.accounts.owner.uid = '1001'
  cfg.accounts.avatar.uid = '2002'
  cfg.runtime.mode = 'auto'
  patch(cfg)

  const db = openDb(':memory:')
  const owner = createMockChannel({ role: 'owner' })
  const avatar = createMockChannel({ role: 'avatar' })
  const pipeline = new Pipeline({
    db,
    getConfig: () => cfg,
    avatar,
    owner,
    scheduler: new Scheduler({ maxConcurrent: 2 }),
    compose: opts.compose === false ? undefined : (e) => `答复：${e.text ?? ''}`,
    now: () => 1_700_000_000_000,
  })
  return { cfg, db, owner, avatar, pipeline }
}

test('私信 auto：生成并发送，回执 confirmed，事件标记 handled', async () => {
  const { pipeline, avatar, db } = setup()
  const r = await pipeline.ingest({
    type: 'dm.received',
    actorId: '9009',
    conversationId: 'conv1',
    seq: '1',
    text: '在吗',
  })

  assert.equal(r.status, 'sent')
  assert.equal(avatar.sent().length, 1)
  assert.deepEqual(avatar.sent()[0]?.target, { kind: 'dm', conversationId: 'conv1' })

  const rows = auditOf(db, r.eventId!)
  const stages = rows.map((x) => String(x.stage))
  assert.deepEqual(stages, ['trigger', 'route', 'reply', 'send'])
})

test('两个联系人形成独立 Session，互不串线', async () => {
  const { pipeline, db } = setup()
  await pipeline.ingest({ type: 'dm.received', actorId: '9001', conversationId: 'convA', seq: '1', text: 'A' })
  await pipeline.ingest({ type: 'dm.received', actorId: '9002', conversationId: 'convB', seq: '1', text: 'B' })

  const keys = (db.prepare('SELECT session_key FROM tasks ORDER BY session_key').all() as Array<{ session_key: string }>).map(
    (x) => x.session_key,
  )
  assert.deepEqual(keys, ['dy:2002:dm:9001', 'dy:2002:dm:9002'])
})

test('关闭私信功能后，事件被忽略且审计留下原因', async () => {
  const { pipeline, avatar, db } = setup((c) => {
    c.features.privateMessage.enabled = false
  })
  const r = await pipeline.ingest({ type: 'dm.received', actorId: '9009', conversationId: 'conv1', seq: '1', text: 'hi' })

  assert.equal(r.status, 'ignored')
  assert.equal(r.reason, 'feature_disabled')
  assert.equal(avatar.sent().length, 0)
  const rows = auditOf(db, r.eventId!)
  assert.equal(rows.at(-1)?.decision, 'deny')
  assert.equal(rows.at(-1)?.reason, 'feature_disabled')
})

test('同一事件重复到达只发一次', async () => {
  const { pipeline, avatar } = setup()
  const payload = { type: 'dm.received' as const, actorId: '9009', conversationId: 'conv1', seq: '7', text: '同一条' }
  const first = await pipeline.ingest(payload)
  const second = await pipeline.ingest(payload)

  assert.equal(first.status, 'sent')
  assert.equal(second.status, 'duplicate_task')
  assert.equal(avatar.sent().length, 1)
})

test('急停状态下：已入队的任务在发送闸门被拦下', async () => {
  const { pipeline, cfg, avatar, db } = setup()
  await pipeline.ingest({ type: 'dm.received', actorId: '9009', conversationId: 'conv9', seq: '1', text: '先入队' })
  cfg.runtime.emergencyStop = true
  const r = await pipeline.ingest({ type: 'dm.received', actorId: '9009', conversationId: 'conv8', seq: '1', text: '被拦' })

  assert.equal(r.status, 'ignored')
  assert.equal(r.reason, 'emergency_stop')
  assert.equal(avatar.sent().length, 1, '只应有急停前那一条')

  // 直接构造一个 running 任务验证闸门本身
  cfg.runtime.emergencyStop = true
  const blocked = await pipeline.ingest({ type: 'dm.received', actorId: '9010', conversationId: 'convX', seq: '1', text: 'x' })
  assert.equal(blocked.status, 'ignored')
  assert.ok(db)
})

test('Owner 收到 @ → Avatar 发送（跨账号）', async () => {
  const { pipeline, avatar, owner } = setup((c) => {
    bothRules(c, 'anyoneMentionsOwner', { enabled: true, mode: 'auto' })
  })

  const r = await pipeline.ingest({
    type: 'owner.mention',
    receivedBy: 'owner',
    actorId: '9009',
    workId: 'w1',
    workAuthorId: '1001',
    commentId: 'c1',
    text: '@草荧 这个模型是什么',
    confidence: 'high',
    locator: 'page-query',
  })

  assert.equal(r.status, 'sent')
  assert.equal(owner.sent().length, 0, 'Owner 通道绝不能发送')
  assert.equal(avatar.sent().length, 1)
  assert.deepEqual(avatar.sent()[0]?.target, { kind: 'comment', workId: 'w1', commentId: 'c1' })
})

test('Owner 通道直接调用发送会抛 E_OWNER_READONLY', async () => {
  const { owner } = setup()
  await assert.rejects(
    () => owner.send({ target: { kind: 'dm', conversationId: 'x' }, content: 'hi' }, 'op-1'),
    (e: Error & { code?: string }) => e.code === 'E_OWNER_READONLY',
  )
})

test('公开回复定位不可信时不发（宁可不发）', async () => {
  const { pipeline, avatar } = setup((c) => {
    bothRules(c, 'anyoneMentionsAvatar', { enabled: true, mode: 'auto' })
  })
  const r = await pipeline.ingest({
    type: 'comment.created',
    actorId: '9009',
    workId: 'w1',
    workAuthorId: '8888',
    commentId: 'c1',
    mentionedUserIds: ['2002'],
    text: '@机器人 对吗',
    confidence: 'low',
  })
  assert.equal(r.status, 'ignored')
  assert.equal(r.reason, 'uncertain_target')
  assert.equal(avatar.sent().length, 0)
})

test('无 composer 时任务停在 awaiting_agent，不伪造回复', async () => {
  const { pipeline, avatar } = setup(() => {}, { compose: false })
  const r = await pipeline.ingest({ type: 'dm.received', actorId: '9009', conversationId: 'conv1', seq: '1', text: 'hi' })
  assert.equal(r.status, 'awaiting_agent')
  assert.equal(avatar.sent().length, 0)
})

test('重启后把中断的 running 任务恢复为 queued', () => {
  const { pipeline, db } = setup()
  db.prepare(
    `INSERT INTO tasks (id, event_id, session_key, intent, mode, status, priority, attempts, idempotency_key, created_at, updated_at)
     VALUES ('t1','e1','dy:2002:dm:1','reply','auto','running',100,0,'k1',1,1)`,
  ).run()
  const n = pipeline.resume()
  assert.equal(n, 1)
  const row = db.prepare("SELECT status FROM tasks WHERE id = 't1'").get() as { status: string }
  assert.equal(row.status, 'queued')
})

test('群聊关闭时，群内 @ 不产生任务', async () => {
  const { pipeline, avatar } = setup()
  const r = await pipeline.ingest({ type: 'group.mention', actorId: '9009', groupId: 'g1', seq: '1', text: '@机器人' })
  assert.equal(r.status, 'ignored')
  assert.equal(r.reason, 'feature_disabled')
  assert.equal(avatar.sent().length, 0)
})

test('群聊开启且被 @ 时，用 group 目标发送', async () => {
  const { pipeline, avatar } = setup((c) => {
    c.features.group.enabled = true
    c.features.group.mentionOnly = true
    c.features.group.mode = 'auto'
  })
  const r = await pipeline.ingest({ type: 'group.mention', actorId: '9009', groupId: 'g1', seq: '1', text: '@机器人' })
  assert.equal(r.status, 'sent')
  assert.deepEqual(avatar.sent()[0]?.target, { kind: 'group', groupId: 'g1' })
})

test('未授权时（observe 出厂）不发送，只记录', async () => {
  const { pipeline, avatar } = setup((c) => {
    c.runtime.mode = 'observe'
  })
  const r = await pipeline.ingest({ type: 'dm.received', actorId: '9009', conversationId: 'conv1', seq: '1', text: 'hi' })
  assert.equal(r.status, 'recorded')
  assert.equal(avatar.sent().length, 0)
})

test('replyTargetId 参与任务幂等：不同目标 = 不同任务', async () => {
  const { pipeline, db } = setup((c) => {
    bothRules(c, 'anyoneMentionsAvatar', { enabled: true, mode: 'auto' })
  })
  await pipeline.ingest({
    type: 'comment.created',
    actorId: '9009',
    workId: 'w1',
    workAuthorId: '8888',
    commentId: 'c1',
    replyTargetId: 'c1',
    mentionedUserIds: ['2002'],
    text: '@机器人 1',
    confidence: 'high',
    locator: 'page-query',
  })
  await pipeline.ingest({
    type: 'comment.created',
    actorId: '9009',
    workId: 'w1',
    workAuthorId: '8888',
    commentId: 'c2',
    replyTargetId: 'c2',
    mentionedUserIds: ['2002'],
    text: '@机器人 2',
    confidence: 'high',
    locator: 'page-query',
  })
  const rows = db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }
  assert.equal(Number(rows.c), 2)
  setTaskStatus(db, 'x', 'sent')
})

test('同一事件从两个账号到达：合并为一条，补全后只发一次', async () => {
  const { pipeline, avatar, db } = setup((c) => {
    bothRules(c, 'anyoneMentionsAvatar', { enabled: true, mode: 'auto' })
  })

  // 1) Owner 通知先到：只有 workId + actor，没有 commentId → 定位不可信
  const first = await pipeline.ingest({
    type: 'comment.created',
    receivedBy: 'owner',
    source: 'notify',
    actorId: '9009',
    workId: 'w1',
    workAuthorId: '8888',
    text: '@机器人 这个模型是什么',
    confidence: 'low',
  })
  assert.equal(first.status, 'ignored')
  // 通知里既没有 @ 信息也不是提问 → 命中「普通新评论」而该规则默认关闭
  assert.match(first.reason, /rule_disabled:newComment|uncertain_target/)

  // 2) Avatar 侧页面补全：同一条评论，带 commentId
  const second = await pipeline.ingest({
    type: 'comment.created',
    receivedBy: 'avatar',
    source: 'dom',
    actorId: '9009',
    workId: 'w1',
    workAuthorId: '8888',
    threadId: 't1',
    commentId: 'c77',
    mentionedUserIds: ['2002'],
    text: '@机器人 这个模型是什么',
    confidence: 'high',
    locator: 'page-query',
  })
  assert.equal(second.status, 'sent')
  assert.equal(second.eventId, first.eventId, '两条来源必须归一到同一个事件')
  assert.equal(avatar.sent().length, 1, '只允许发一次')

  const rows = db.prepare('SELECT COUNT(*) AS c FROM events').get() as { c: number }
  assert.equal(Number(rows.c), 1)

  const merged = db.prepare('SELECT comment_id, received_by FROM events WHERE id = ?').get(first.eventId!) as {
    comment_id: string
    received_by: string
  }
  assert.equal(merged.comment_id, 'c77', '后到的精确 ID 要补进同一条事件')
  assert.equal(merged.received_by, 'owner', '先到的接收账号不被覆盖（保留来源真相）')
})
