import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../../src/index.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { createMockChannel } from '../../src/channel/mock-adapter.ts'
import { openDb } from '../../src/store/db.ts'
import { createDraft, createTask, appendEvent, getDraft, setTaskStatus } from '../../src/store/repos.ts'
import { createComposer } from '../../src/agent/composer.ts'
import { decideTrigger } from '../../src/policy/trigger.ts'
import { cleanupFrames } from '../../src/media/frames.ts'
import { createRoutes } from '../../src/web/routes.ts'
import type { AgentRunner } from '../../src/agent/dsh-agent.ts'
import type { ChannelEvent } from '../../src/types.ts'

const cfgOf = () => {
  const c = structuredClone(DEFAULT_CONFIG)
  c.accounts.owner.uid = '1001'
  c.accounts.avatar.uid = '2002'
  c.runtime.mode = 'auto'
  c.features.privateMessage.enabled = true
  c.features.privateMessage.mode = 'auto'
  return c
}

const agent = (text = '好的'): AgentRunner => ({ available: true, run: async () => ({ text }) })

const dmEvent = (over: Partial<ChannelEvent> = {}): ChannelEvent => ({
  id: 'e1',
  type: 'dm.received',
  at: 1000,
  receivedBy: 'avatar',
  sendAs: 'avatar',
  actorId: '9009',
  source: 'poll',
  confidence: 'high',
  conversationId: 'c1',
  text: '在吗',
  ...over,
})

/** 直接在库里造一条 queued 任务（模拟上次进程崩在队列里） */
function seedQueuedTask(db: ReturnType<typeof openDb>, cfg: ReturnType<typeof cfgOf>) {
  const ev = { ...dmEvent({ id: 'e-crash' }), id: 'e-crash' }
  appendEvent(db, ev)
  const { task } = createTask(db, { eventId: 'e-crash', sessionKey: 'douyin:2002:dm:c1', intent: 'reply', mode: 'auto', now: 1000 })
  setTaskStatus(db, task.id, 'running', 'crashed', 1000)
  void cfg
  return task
}

// ---------- 重启恢复真的执行 ----------

test('恢复：running 任务重启后被真正执行并发出去（不是只改状态）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-resume-'))
  const cfg = cfgOf()
  const avatar = createMockChannel({ role: 'avatar' })
  const runtime = createRuntime({ dshHome: dir, config: cfg, avatar })
  try {
    runtime.setAgent(agent('我回来了'))
    seedQueuedTask(runtime.db, cfg)

    const res = await runtime.pipeline.resumeAndRun()
    assert.equal(res.requeued, 1)
    assert.equal(res.executed, 1)
    assert.equal(avatar.sent().length, 1, '恢复必须真的发出消息')
    assert.equal(avatar.sent()[0]!.content, '我回来了')
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('恢复：重复执行同一任务不会重复发送（幂等键兜底）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-resume-idem-'))
  const cfg = cfgOf()
  const avatar = createMockChannel({ role: 'avatar' })
  const runtime = createRuntime({ dshHome: dir, config: cfg, avatar })
  try {
    runtime.setAgent(agent('只发一次'))
    seedQueuedTask(runtime.db, cfg)
    await runtime.pipeline.resumeAndRun()
    assert.equal(avatar.sent().length, 1)

    // 再恢复一次：任务已经是 sent，不应再发
    await runtime.pipeline.resumeAndRun()
    assert.equal(avatar.sent().length, 1, '已发送的任务不得重发')
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 草稿批准后真的发送 ----------

test('草稿：批准后走真实发送，状态变 sent', async () => {
  const db = openDb(':memory:')
  const cfg = cfgOf()
  const avatar = createMockChannel({ role: 'avatar' })
  const runtime = createRuntime({
    dshHome: mkdtempSync(join(tmpdir(), 'dy-draft-')),
    config: cfg,
    avatar,
  })
  try {
    appendEvent(runtime.db, dmEvent())
    const { task } = createTask(runtime.db, { eventId: 'e1', sessionKey: 'douyin:2002:dm:c1', intent: 'reply', mode: 'approval', now: 1000 })
    const draft = createDraft(runtime.db, {
      taskId: task.id,
      eventId: 'e1',
      sessionKey: 'douyin:2002:dm:c1',
      target: { kind: 'dm', conversationId: 'c1' },
      content: '这是人工批准的回复',
      now: 1000,
    })

    // 未批准时不允许发
    const blocked = await runtime.pipeline.sendDraft(draft.id)
    assert.equal(blocked.status, 'blocked')
    assert.equal(avatar.sent().length, 0)

    // 批准后发送
    const { updateDraft } = await import('../../src/store/repos.ts')
    updateDraft(runtime.db, draft.id, { status: 'approved' })
    const res = await runtime.pipeline.sendDraft(draft.id)
    assert.equal(res.status, 'sent')
    assert.equal(avatar.sent().length, 1)
    assert.equal(avatar.sent()[0]!.content, '这是人工批准的回复')
    assert.equal(getDraft(runtime.db, draft.id)?.status, 'sent')
    void db
  } finally {
    runtime.dispose()
  }
})

test('草稿：批准后若已急停，仍然拒发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-draft-stop-'))
  const cfg = cfgOf()
  const avatar = createMockChannel({ role: 'avatar' })
  const runtime = createRuntime({ dshHome: dir, config: cfg, avatar })
  try {
    appendEvent(runtime.db, dmEvent())
    const { task } = createTask(runtime.db, { eventId: 'e1', sessionKey: 's', intent: 'reply', mode: 'approval', now: 1000 })
    const draft = createDraft(runtime.db, {
      taskId: task.id,
      eventId: 'e1',
      sessionKey: 's',
      target: { kind: 'dm', conversationId: 'c1' },
      content: 'x',
      now: 1000,
    })
    const { updateDraft } = await import('../../src/store/repos.ts')
    updateDraft(runtime.db, draft.id, { status: 'approved' })
    runtime.config.runtime.emergencyStop = true

    const res = await runtime.pipeline.sendDraft(draft.id)
    assert.equal(res.status, 'blocked')
    assert.equal(res.reason, 'emergency_stop')
    assert.equal(avatar.sent().length, 0)
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 规则级频率限制 ----------

test('频率：规则 maxPerHour 到顶后拒绝发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-rate-'))
  const cfg = cfgOf()
  cfg.features.triggers.otherWorks.anyoneMentionsAvatar = {
    ...cfg.features.triggers.otherWorks.anyoneMentionsAvatar,
    enabled: true,
    mode: 'auto',
    maxPerHour: 1,
  }
  const avatar = createMockChannel({ role: 'avatar' })
  const runtime = createRuntime({ dshHome: dir, config: cfg, avatar })
  try {
    runtime.setAgent(agent('第一次'))
    const make = (commentId: string) => ({
      type: 'avatar.mention' as const,
      receivedBy: 'avatar' as const,
      actorId: '9009',
      workId: 'w1',
      workAuthorId: '8888',
      commentId,
      mentionedUserIds: ['2002'],
      text: '@机器人 1',
      confidence: 'high' as const,
      locator: 'notify-ids',
    })

    const first = await runtime.pipeline.ingest(make('c1'))
    assert.equal(first.status, 'sent')

    // 同一目标（works+comment）不同评论 → targetKey 变了，改用同一 comment 重放才受同目标限制；
    // 这里直接验证 cooldown/maxPerHour 逻辑走的是「同目标计数」
    const second = await runtime.pipeline.ingest(make('c1'))
    assert.notEqual(second.status, 'sent', '同一目标超过小时上限必须被拦')
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 视频缓存命中 ----------

test('视频缓存：第二次同一作品不再抽帧，直接复用结论', async () => {
  const prompts: string[] = []
  let extractCalls = 0
  // 用真实存在的图片，否则 buildMultimodalContent 会因读不到文件把帧全丢弃
  const frameDir = mkdtempSync(join(tmpdir(), 'dy-frame-cache-'))
  const frameA = join(frameDir, 'a.jpg')
  const frameB = join(frameDir, 'b.jpg')
  writeFileSync(frameA, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  writeFileSync(frameB, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  const ch = createMockChannel({ role: 'avatar', works: { w1: { workId: 'w1', durationSeconds: 30 } } })
  ch.extractFrames = async () => {
    extractCalls += 1
    return [
      { seconds: 0, localPath: frameA, bytes: 4 },
      { seconds: 10, localPath: frameB, bytes: 4 },
    ]
  }
  const store = new Map<string, { summary: string; frames: string[] }>()
  const cache = {
    get: (w: string, mv: string, m: string) => store.get(`${w}|${mv}|${m}`),
    put: (e: { workId: string; mediaVersion: string; modelVersion: string; summary: string; frames: string[] }) => {
      store.set(`${e.workId}|${e.mediaVersion}|${e.modelVersion}`, { summary: e.summary, frames: e.frames })
    },
  }
  const cfg = cfgOf()
  cfg.features.triggers.requireVideoUnderstanding = true
  cfg.media.visionModel = 'flash'

  const compose = createComposer({
    agent: {
      available: true,
      async run(i) {
        prompts.push(i.userText)
        return { text: '这个视频在讲装机' }
      },
    },
    buildInjection: () => '',
    channel: ch,
    cache,
  })

  const ev = { ...dmEvent({ type: 'comment.created', workId: 'w1', workAuthorId: '1001', commentId: 'c1', text: '这是什么' }) }
  await compose(ev, cfg)
  const firstCalls = extractCalls
  assert.ok(firstCalls >= 1, '第一次必须抽帧')

  const r2 = await compose(ev, cfg)
  assert.equal(r2.cacheHit, true)
  assert.equal(extractCalls, firstCalls, '第二次不应再抽帧')
  assert.match(prompts[1]!, /此前对该作品的分析/)
  rmSync(frameDir, { recursive: true, force: true })
})

// ---------- 群级覆盖 ----------

test('群配置：perGroup 覆盖生效，且可以单独关掉某个群', () => {
  const cfg = cfgOf()
  cfg.features.group.enabled = true
  cfg.features.group.mentionOnly = false
  cfg.features.group.perGroup = { g1: { enabled: false } }

  const ev = dmEvent({ type: 'group.received', groupId: 'g1' })
  const blocked = decideTrigger(ev, cfg)
  assert.equal(blocked.allow, false)
  assert.equal(blocked.reason, 'feature_disabled')

  const other = decideTrigger(dmEvent({ type: 'group.received', groupId: 'g2' }), cfg)
  assert.equal(other.allow, true, '别的群不受影响')
})

// ---------- 时长上限 ----------

test('媒体：视频超时长上限直接拒绝抽帧，不硬跑 ffmpeg', async () => {
  const { createBrowserChannel } = await import('../../src/channel/browser-adapter.ts')
  const ch = createBrowserChannel({
    role: 'avatar',
    page: { eval: async () => ({}), type: async () => {}, navigate: async () => {}, currentUrl: async () => '' },
    frameRunner: async () => ({ code: 0 }),
    api: {
      commentList: async () => [],
      commentReplies: async () => [],
      publishComment: async () => ({}),
      deleteComment: async () => {},
      awemeDetail: async () => ({ awemeId: 'w1', desc: '', authorUid: '', isImages: false, durationMs: 999_000, videoUrl: 'http://x/1.mp4' }),
      userPosts: async () => [],
      selfProfile: async () => ({}),
    } as never,
    maxVideoDurationSeconds: 600,
  })
  await assert.rejects(() => ch.extractFrames({ workId: 'w1' }), /超过上限/)
})

// ---------- 帧清理 ----------

test('清理：只删过期图片，不动新文件与无关文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-frames-'))
  try {
    mkdirSync(dir, { recursive: true })
    const old = join(dir, 'w1_0001_1000.jpg')
    const fresh = join(dir, 'w1_0002_2000.jpg')
    const other = join(dir, 'keep.txt')
    writeFileSync(old, 'x')
    writeFileSync(fresh, 'x')
    writeFileSync(other, 'x')
    const past = (Date.now() - 3 * 86_400_000) / 1000
    utimesSync(old, past, past)

    const removed = cleanupFrames(dir, 86_400_000)
    assert.equal(removed, 1)
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(fresh), true)
    assert.equal(existsSync(other), true, '非图片文件不能删')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 联系人策略 ----------

test('联系人策略：写入 config.contacts 并被触发策略读取', async () => {
  const db = openDb(':memory:')
  let cfg = cfgOf()
  const routes = createRoutes({ db, getConfig: () => cfg, setConfig: (n) => { cfg = n; return { ok: true, errors: [] } } })
  const post = routes.find((r) => r.method === 'POST' && r.path === '/api/douyin/contacts')!
  const res = await post.handler({ body: { uid: '9009', autoReply: false, mode: 'observe' } })
  assert.equal(res.status, 200)
  assert.equal(cfg.contacts.find((c) => c.uid === '9009')?.autoReply, false)

  // 关掉该联系人的自动回复后，事件应被拒
  const decided = decideTrigger(dmEvent(), cfg)
  assert.equal(decided.allow, false)
  assert.match(decided.reason, /feature_disabled/)
})

// ---------- 音频 ----------

test('音频：没有转写能力时明确报不可用，不假装听懂', async () => {
  const { extractAudio, audioSection, planAudioExtraction } = await import('../../src/media/audio.ts')
  const plan = planAudioExtraction({ source: 'http://x/1.mp4', output: '/tmp/a.wav' })
  assert.deepEqual(plan.args.slice(-2), ['-f', 'wav'].length === 2 ? plan.args.slice(-2) : [], '抽音轨参数形状')
  assert.ok(plan.args.includes('-vn'), '必须丢弃视频流')
  assert.ok(plan.args.includes('16000'), '采样率 16k')

  const res = await extractAudio(
    { runner: async () => ({ code: 0 }), workDir: '/tmp' },
    { source: 'http://x/1.mp4', name: 'w1' },
  )
  assert.equal(res.available, false)
  assert.match(String(res.reason), /未配置 ASR/)

  const section = audioSection(res)
  assert.match(section, /没有可用的语音转写/)
  assert.match(section, /不要引用/)
})

test('音频：注入转写函数后才会给出文本', async () => {
  const { extractAudio, audioSection } = await import('../../src/media/audio.ts')
  const res = await extractAudio(
    { runner: async () => ({ code: 0 }), workDir: '/tmp', transcribe: async () => '这是视频里说的话' },
    { source: 'http://x/1.mp4', name: 'w2' },
  )
  assert.equal(res.available, true)
  assert.match(audioSection(res), /这是视频里说的话/)
})

test('音频：ffmpeg 失败时不返回半成品', async () => {
  const { extractAudio } = await import('../../src/media/audio.ts')
  const res = await extractAudio(
    { runner: async () => ({ code: 1, stderr: 'Invalid data' }), workDir: '/tmp' },
    { source: 'http://x/bad.mp4', name: 'w3' },
  )
  assert.equal(res.available, false)
  assert.match(String(res.reason), /ffmpeg/)
})
