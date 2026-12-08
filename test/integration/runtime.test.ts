import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMockChannel } from '../../src/channel/mock-adapter.ts'
import { createRuntime } from '../../src/index.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'

function withRuntime(fn: (r: ReturnType<typeof createRuntime>, dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dy-runtime-'))
    const cfg = structuredClone(DEFAULT_CONFIG)
    cfg.accounts.owner.uid = '1001'
    cfg.accounts.avatar.uid = '2002'
    cfg.runtime.mode = 'auto'
    const r = createRuntime({
      dshHome: dir,
      config: cfg,
      owner: createMockChannel({ role: 'owner' }),
      avatar: createMockChannel({ role: 'avatar' }),
      compose: () => '好的',
      now: () => 1_700_000_000_000,
    })
    try {
      await fn(r, dir)
    } finally {
      r.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('运行时：9 个管理接口 + 5 个感知器，且不泄漏真实发送', withRuntime(async (r) => {
  assert.equal(r.routes.length, 9)
  assert.deepEqual(r.bus.ids, [
    'OwnerNotificationWatcher',
    'OwnerCreatorWatcher',
    'AvatarNotificationWatcher',
    'AvatarDMWatcher',
    'AvatarGroupWatcher',
  ])
  assert.equal((r.avatar as unknown as { sent: () => unknown[] }).sent().length, 0)
}))

test('运行时：人格 + 抽取 + 注入 + 记忆检索串起来', withRuntime(async (r) => {
  const p = r.persona.save({ name: '小汐', identity: '抖音上的 AI 分身' })
  assert.equal(p.version, 1)

  const n = r.rememberFrom({ text: '我叫小林，我喜欢看数码测评', surface: 'dm', contactUid: '9009' })
  assert.equal(n, 2)

  const prompt = r.buildPrompt({ text: '数码测评', surface: 'dm', contactUid: '9009' })
  assert.match(prompt, /小汐/)
  assert.match(prompt, /AI 分身/)
  assert.match(prompt, /你可能记得/)
  assert.match(prompt, /数码测评/)
  assert.match(prompt, /私信/)
}))

test('运行时：关闭长期记忆后，抽取与注入都不再工作', withRuntime(async (r) => {
  r.memory.remember({ scope: 'dm:9009', kind: 'fact', text: '小林', importance: 1 })
  assert.match(r.buildPrompt({ text: '小林', surface: 'dm', contactUid: '9009' }), /你可能记得/)
  r.config.memory.enabled = false
  assert.equal(r.rememberFrom({ text: '我叫小林', surface: 'dm', contactUid: '9009' }), 0)
  const prompt = r.buildPrompt({ text: '小林', surface: 'dm', contactUid: '9009' })
  assert.equal(/你可能记得/.test(prompt), false)
}))

test('运行时：dashboard 反映真实状态（模式/记忆条数/待办任务）', withRuntime(async (r) => {
  r.rememberFrom({ text: '我叫小林', surface: 'dm', contactUid: '9009' })
  const dash = r.routes.find((x) => x.path === '/api/douyin/dashboard')!.handler({})
  const body = dash.body as Record<string, unknown>
  assert.equal(body.mode, 'auto')
  assert.equal(body.memoryItems, 1)
  assert.equal((body.accounts as { owner: { readOnly: boolean } }).owner.readOnly, true)
}))

test('运行时：Owner 通道在任何路径下都发不出去', withRuntime(async (r) => {
  await assert.rejects(
    () => r.owner.send({ target: { kind: 'dm', conversationId: 'x' }, content: 'hi' }, 'op-x'),
    (e: Error & { code?: string }) => e.code === 'E_OWNER_READONLY',
  )
}))


test('运行时：磁盘配置保存立即更新运行模式，并在重启后恢复', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-config-live-'))
  const r = createRuntime({ dshHome: dir })
  try {
    const next = structuredClone(r.config)
    next.runtime.mode = 'draft'
    const put = r.routes.find((x) => x.path === '/api/douyin/config' && x.method === 'PUT')!
    assert.equal(put.handler({ body: next }).status, 200)
    assert.equal(r.config.runtime.mode, 'draft')
    const get = r.routes.find((x) => x.path === '/api/douyin/config' && x.method === 'GET')!
    assert.equal((get.handler({}).body as typeof next).runtime.mode, 'draft')
  } finally {
    r.dispose()
    try {
      const reopened = createRuntime({ dshHome: dir })
      try { assert.equal(reopened.config.runtime.mode, 'draft') } finally { reopened.dispose() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
