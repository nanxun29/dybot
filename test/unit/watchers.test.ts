import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/store/db.ts'
import { createMockChannel } from '../../src/channel/mock-adapter.ts'
import { Pipeline } from '../../src/runtime/pipeline.ts'
import { Scheduler } from '../../src/runtime/scheduler.ts'
import { AvatarDMWatcher, AvatarGroupWatcher, AvatarNotificationWatcher, OwnerCreatorWatcher, OwnerNotificationWatcher, WatcherBus } from '../../src/runtime/watchers.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'

const ctxIds = { ownerUid: '1001', avatarUid: '2002' }

test('Owner 通知：有评论 ID 才是高可信，否则低可信', () => {
  const ch = createMockChannel({ role: 'owner' })
  const w = new OwnerNotificationWatcher(ch, ctxIds)
  const withId = w.map({ type: 'owner.mention', actorId: '9009', workId: 'w1', commentId: 'c1' }, 1000)!
  assert.equal(withId.confidence, 'high')
  assert.equal(withId.locator, 'notify-ids')

  const noId = w.map({ type: 'owner.mention', actorId: '9009', workId: 'w1' }, 1000)!
  assert.equal(noId.confidence, 'low')
  assert.equal(noId.receivedBy, 'owner')
  assert.equal(noId.sendAs, 'avatar', 'Owner 收到，但发送账号永远是 Avatar')
})

test('Owner 作品监控：跳过主人自己的评论，且增量不重复', async () => {
  const comments = {
    w1: [
      { commentId: 'c1', authorId: '9009', authorName: '甲', text: '这是什么模型' },
      { commentId: 'c2', authorId: '1001', authorName: '主人', text: '我自己的评论' },
    ],
  }
  const ch = createMockChannel({ role: 'owner', comments })
  const w = new OwnerCreatorWatcher(ch, ctxIds, () => ['w1'])

  const first = await w.poll()
  assert.equal(first.length, 1, '主人的评论必须被跳过')
  assert.equal(first[0]?.commentId, 'c1')
  assert.equal(first[0]?.workAuthorId, '1001')

  const second = await w.poll()
  assert.equal(second.length, 0, '同一评论不应重复产出')
})

test('群聊 @ 判定只看 uid：@ 了别人才算普通群消息', () => {
  const ch = createMockChannel({ role: 'avatar' })
  const w = new AvatarGroupWatcher(ch, ctxIds)

  const mentioned = w.map({ type: 'group.received', groupId: 'g1', actorId: '9009', text: '在吗', mentionedUserIds: ['2002'] }, 1)!
  assert.equal(mentioned.type, 'group.mention')
  assert.equal(mentioned.locator, 'mention')

  const other = w.map({ type: 'group.received', groupId: 'g1', actorId: '9009', text: '@别人', mentionedUserIds: ['3333'] }, 1)!
  assert.equal(other.type, 'group.received')
})

test('私信 watcher：会话对得上即高可信，事件来源如实记录', () => {
  const ch = createMockChannel({ role: 'avatar' })
  const bus = new WatcherBus({
    pipeline: {} as never,
    owner: createMockChannel({ role: 'owner' }),
    avatar: ch,
    ctx: ctxIds,
  })
  assert.equal(bus.ids.length, 5)
  assert.ok(bus.ids.includes('AvatarDMWatcher'))

  const dm = bus.watchers.find((x) => x.id === 'AvatarDMWatcher')!
  const e = dm.map({ type: 'dm.received', conversationId: 'conv1', actorId: '9009', text: '在吗', source: 'ws' }, 1)!
  assert.equal(e.confidence, 'high')
  assert.equal(e.source, 'ws')
  assert.equal(e.conversationId, 'conv1')
})

test('总线：群 @ 事件走通 pipeline 并发出，且只发一次', async () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.accounts.owner.uid = '1001'
  cfg.accounts.avatar.uid = '2002'
  cfg.runtime.mode = 'auto'
  cfg.features.group.enabled = true
  cfg.features.group.mode = 'auto'
  cfg.features.group.mentionOnly = true

  const db = openDb(':memory:')
  const owner = createMockChannel({ role: 'owner' })
  const avatar = createMockChannel({ role: 'avatar' })
  const pipeline = new Pipeline({
    db,
    getConfig: () => cfg,
    owner,
    avatar,
    scheduler: new Scheduler({ maxConcurrent: 1 }),
    compose: () => '好的',
  })

  const bus = new WatcherBus({ pipeline, owner, avatar, ctx: ctxIds })
  const r = await bus.deliver({
    type: 'group.received',
    groupId: 'g1',
    actorId: '9009',
    text: '@机器人 在吗',
    mentionedUserIds: ['2002'],
    seq: '11',
  })

  assert.equal(r?.watcher, 'AvatarGroupWatcher')
  assert.equal(r?.status, 'sent')
  assert.equal(avatar.sent().length, 1)
  assert.deepEqual(avatar.sent()[0]?.target, { kind: 'group', groupId: 'g1' })

  // 同一条再来一次：合并 + 幂等，不再发送
  const again = await bus.deliver({
    type: 'group.received',
    groupId: 'g1',
    actorId: '9009',
    text: '@机器人 在吗',
    mentionedUserIds: ['2002'],
    seq: '11',
  })
  assert.equal(again?.status, 'duplicate_task')
  assert.equal(avatar.sent().length, 1)
})

test('未 @ 机器人的群消息：记录但不回复', async () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.accounts.avatar.uid = '2002'
  cfg.accounts.owner.uid = '1001'
  cfg.runtime.mode = 'auto'
  cfg.features.group.enabled = true
  cfg.features.group.mentionOnly = true

  const db = openDb(':memory:')
  const owner = createMockChannel({ role: 'owner' })
  const avatar = createMockChannel({ role: 'avatar' })
  const pipeline = new Pipeline({ db, getConfig: () => cfg, owner, avatar, compose: () => 'x' })
  const bus = new WatcherBus({ pipeline, owner, avatar, ctx: ctxIds })

  const r = await bus.deliver({ type: 'group.received', groupId: 'g1', actorId: '9009', text: '随便聊聊', mentionedUserIds: [] })
  assert.equal(r?.status, 'ignored')
  assert.equal(r?.reason, 'not_mentioned')
  assert.equal(avatar.sent().length, 0)
})

test('Avatar 通知 watcher 只接 @ 与评论回复两类', () => {
  const w = new AvatarNotificationWatcher(createMockChannel({ role: 'avatar' }), ctxIds)
  assert.equal(w.map({ type: 'avatar.mention', actorId: '9009', commentId: 'c1', workId: 'w1' }, 1)!.type, 'avatar.mention')
  assert.equal(w.map({ type: 'dm.received' } as never, 1), null)
})


test('同账号感知器串行操作页面，两个账号仍可同时轮询', async () => {
  const db = openDb(':memory:')
  const owner = createMockChannel({ role: 'owner' })
  const avatar = createMockChannel({ role: 'avatar' })
  const pipeline = new Pipeline({ db, getConfig: () => DEFAULT_CONFIG, owner, avatar })
  const bus = new WatcherBus({ pipeline, owner, avatar, ctx: ctxIds })
  const active = { owner: 0, avatar: 0 }
  let overlap = false
  let bothAccounts = false
  let completed = 0
  let done!: () => void
  const finished = new Promise<void>((resolve) => { done = resolve })
  for (const watcher of bus.watchers) {
    watcher.poll = async () => {
      active[watcher.account]++
      if (active[watcher.account] > 1) overlap = true
      if (active.owner && active.avatar) bothAccounts = true
      await new Promise((resolve) => setTimeout(resolve, 5))
      active[watcher.account]--
      completed++
      if (completed >= 5) done()
      return []
    }
  }
  const deadline = setTimeout(() => done(), 1000)
  try {
    bus.start(1)
    await finished
    bus.stop()
    await bus.whenIdle()
    assert.ok(completed >= 5)
    assert.equal(overlap, false)
    assert.equal(bothAccounts, true)
  } finally { clearTimeout(deadline); bus.stop(); db.close() }
})

test('AvatarDMWatcher：跳过未变化/自己刚发会话，且单会话超时不丢弃其他会话新消息', async () => {
  const cursorsMap = new Map<string, string>([
    ['dm:c-unchanged', '100'],
    ['dm:c-new', '200'],
    ['dm:c-timeout', '300'],
  ])
  const cursors = {
    get: (k: string) => cursorsMap.get(k),
    set: (k: string, v: string) => { cursorsMap.set(k, v) },
  }
  const opened: string[] = []
  const errors: unknown[] = []
  const ch = {
    ...createMockChannel({ role: 'avatar' }),
    async listConversations() {
      return [
        { conversationId: 'c-unchanged', name: '旧会话', isGroup: false, lastMessageId: '100', lastSenderId: 'u1' },
        { conversationId: 'c-self', name: '自己刚发', isGroup: false, lastMessageId: '150', lastSenderId: 'bot' },
        { conversationId: 'c-new', name: '有新消息', isGroup: false, lastMessageId: '205', lastSenderId: 'u2' },
        { conversationId: 'c-timeout', name: '慢会话', isGroup: false, lastMessageId: '305', lastSenderId: 'u3' },
      ]
    },
    async readMessages({ conversationId }: { conversationId: string }) {
      opened.push(conversationId)
      if (conversationId === 'c-timeout') throw new Error('E_TIMEOUT')
      if (conversationId === 'c-new') {
        return [{ seq: '205', senderId: 'u2', text: '新私信', at: 1000 }]
      }
      return []
    },
  }
  const watcher = new AvatarDMWatcher(ch, { ownerUid: 'u2', avatarUid: 'bot' }, cursors, (e) => errors.push(e))
  const raws = await watcher.poll()

  // 未变化和自己刚发的绝不点开
  assert.deepEqual(opened, ['c-new', 'c-timeout'])
  // 即使后面的 c-timeout 抛错，c-new 读到的新私信依然完整产出不丢失
  assert.equal(raws.length, 1)
  assert.equal(raws[0].text, '新私信')
  assert.equal(errors.length, 1)
  // 游标更新正确：c-self 同步到 150，c-new 推进到 205，c-timeout 保持 300 不跳过
  assert.equal(cursorsMap.get('dm:c-self'), '150')
  assert.equal(cursorsMap.get('dm:c-new'), '205')
  assert.equal(cursorsMap.get('dm:c-timeout'), '300')
})

test('OwnerCreatorWatcher：重启后同页混有新旧评论时逐条按游标跳过旧评论，绝不重放', async () => {
  const cursorsMap = new Map<string, string>([['creator:w-1', '7706000000000000000']])
  const cursors = {
    get: (k: string) => cursorsMap.get(k),
    set: (k: string, v: string) => { cursorsMap.set(k, v) },
  }
  const ch = {
    ...createMockChannel({ role: 'owner' }),
    async listComments() {
      return {
        items: [
          { commentId: '7705839950088766266', authorId: 'u-old-1', authorName: '旧1', text: '旧评论1', at: 1000 },
          { commentId: '7706000000000000000', authorId: 'u-old-2', authorName: '旧2', text: '边界旧评论', at: 2000 },
          { commentId: '7707000000000000001', authorId: 'u-new-1', authorName: '新1', text: '真正的新评论', at: 3000 },
        ],
      }
    },
  }
  const watcher = new OwnerCreatorWatcher(ch, ctxIds, () => ['w-1'], cursors)
  const raws = await watcher.poll()
  assert.equal(raws.length, 1)
  assert.equal(raws[0].commentId, '7707000000000000001')
  assert.equal(cursorsMap.get('creator:w-1'), '7707000000000000001')
})
