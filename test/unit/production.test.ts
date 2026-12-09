import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootstrapChannels } from '../../src/runtime/bootstrap.ts'
import { createRuntime } from '../../src/index.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { extractFramesAt } from '../../src/media/frames.ts'
import { openDb } from '../../src/store/db.ts'
import { createDraft, getDraft } from '../../src/store/repos.ts'
import { createRoutes } from '../../src/web/routes.ts'

const cfg = () => {
  const c = structuredClone(DEFAULT_CONFIG)
  c.accounts.owner.uid = '1001'
  c.accounts.avatar.uid = '2002'
  return c
}

test('生产模式没有 CDP 端点 → 通道不可用，绝不静默降级 Mock', async () => {
  const c = cfg()
  const boot = await bootstrapChannels({ config: c, mode: 'production', endpoints: {} })
  assert.equal(boot.owner.kind, 'unavailable')
  assert.equal(boot.avatar.kind, 'unavailable')
  assert.ok(boot.blockers.length >= 2)
  const mockCap = boot.capabilities.find((x) => x.id === 'channel.mock')
  assert.equal(mockCap?.support, '已实现', '生产模式下 mock 不应被标成正在使用')
})

test('开发模式且启用 mock → 才允许 Mock 顶替', async () => {
  const c = cfg()
  c.channel.mock.enabled = true
  const boot = await bootstrapChannels({ config: c, mode: 'test', endpoints: {} })
  assert.equal(boot.owner.kind, 'mock')
  assert.equal(boot.avatar.kind, 'mock')
})

test('Agent 不可用时明确报告原因，而不是假装能回', async () => {
  const boot = await bootstrapChannels({ config: cfg(), mode: 'production', endpoints: {} })
  assert.equal(boot.agent.available, false)
  assert.match(String(boot.agent.reason), /agents/)
  await assert.rejects(() => boot.agent.run({ sessionKey: 's', systemPrompt: '', userText: 'hi' }))
})

test('指定时间点抽帧：每个时间点单独 seek，不是改时间戳', async () => {
  const calls: string[][] = []
  const runner = async (argv: string[]) => {
    calls.push(argv)
    return { code: 0 }
  }
  const res = await extractFramesAt(runner, { source: '/tmp/a.mp4', times: [1.5, 7, 12.25], dir: '/tmp/out', namePrefix: 'w1' })
  assert.equal(res.frames.length, 3)
  assert.equal(calls.length, 3, '必须一个时间点一次 ffmpeg 调用')
  for (const [i, argv] of calls.entries()) {
    const idx = argv.indexOf('-ss')
    assert.ok(idx >= 0, '必须带 -ss')
    assert.equal(Number(argv[idx + 1]), [1.5, 7, 12.25][i])
    assert.ok(argv.some((a) => a.includes(`_${Math.round([1.5, 7, 12.25][i]! * 1000)}.jpg`)), '输出文件名要带真实时间')
  }
  assert.equal(res.frames[1]?.seconds, 7)
})

test('关系/情绪有独立开关：关掉后不再产生任何影响', () => {
  const c = cfg()
  c.relationship.enabled = false
  c.mood.enabled = false
  const dir = mkdtempSync(join(tmpdir(), 'dy-switch-'))
  const r = createRuntime({ dshHome: dir, config: c, now: () => 1000 })
  try {
    assert.equal(r.relationship.get('9009'), undefined)
    assert.equal(r.relationship.interact('9009', 0.2), undefined)
    assert.equal(r.mood.describe(), '')

    r.config.relationship.enabled = true
    assert.ok(r.relationship.interact('9009', 0.2))
  } finally {
    r.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('关闭长期记忆后：已有记忆也不再注入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-memoff-'))
  const c = cfg()
  const r = createRuntime({ dshHome: dir, config: c, now: () => 1000 })
  try {
    r.memory.remember({ scope: 'dm:9009', kind: 'fact', text: '用户养了一只猫', importance: 1 })
    assert.match(r.buildPrompt({ text: '猫', surface: 'dm', contactUid: '9009' }), /你可能记得/)

    r.config.memory.enabled = false
    assert.equal(/你可能记得/.test(r.buildPrompt({ text: '猫', surface: 'dm', contactUid: '9009' })), false)
  } finally {
    r.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('草稿持久化 + 批准前复检：功能关了就拒绝批准', async () => {
  const db = openDb(':memory:')
  const c = cfg()
  createDraft(db, {
    taskId: 't1',
    eventId: 'e1',
    sessionKey: 's1',
    target: { kind: 'dm', conversationId: 'conv1' },
    content: '这是草稿正文',
    now: 1000,
  })
  const routes = createRoutes({ db, getConfig: () => c, now: () => 2000 })
  const list = await routes.find((x) => x.path === '/api/douyin/drafts' && x.method === 'GET')!.handler({})
  assert.equal((list.body as { items: unknown[] }).items.length, 1)

  const approve = routes.find((x) => x.path === '/api/douyin/drafts' && x.method === 'POST')!
  c.features.privateMessage.enabled = false
  const rejected = await approve.handler({ body: { id: (list.body as { items: Array<{ id: string }> }).items[0]!.id, action: 'approve' } })
  assert.equal(rejected.status, 400)

  c.features.privateMessage.enabled = true
  const okRes = await approve.handler({ body: { id: (list.body as { items: Array<{ id: string }> }).items[0]!.id, action: 'approve' } })
  assert.equal(okRes.status, 200)
  assert.equal((okRes.body as { draft: { status: string } }).draft.status, 'approved')
})
