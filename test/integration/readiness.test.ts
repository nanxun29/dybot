import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime, apply } from '../../src/index.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'
import { createMockChannel } from '../../src/channel/mock-adapter.ts'
import type { BootstrapResult } from '../../src/runtime/bootstrap.ts'
import { appendEvent, createTask, setTaskStatus, beginSend } from '../../src/store/repos.ts'
import type { ChannelEvent } from '../../src/types.ts'

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}
const config = () => {
  const c = structuredClone(DEFAULT_CONFIG)
  c.accounts.owner.uid = '1001'; c.accounts.avatar.uid = '2002'
  c.runtime.mode = 'auto'; c.runtime.limits.minIntervalMs = 0; c.runtime.limits.maxConcurrentSessions = 4
  c.features.privateMessage.enabled = true; c.features.privateMessage.mode = 'auto'
  c.media.enabled = false
  return c
}
const event = (id = 'e1'): ChannelEvent => ({ id, type: 'dm.received', at: 1000, receivedBy: 'avatar', sendAs: 'avatar', actorId: '9009', conversationId: id, seq: id, text: '你好', source: 'poll', confidence: 'high' })
const boot = (): BootstrapResult => ({
  owner: { kind: 'mock', channel: createMockChannel({ role: 'owner' }) },
  avatar: { kind: 'mock', channel: createMockChannel({ role: 'avatar' }) },
  agent: { available: true, run: async () => ({ text: '已恢复' }) },
  capabilities: [], blockers: [],
})
async function fixture(fn: (r: ReturnType<typeof createRuntime>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'dy-readiness-'))
  const r = createRuntime({ dshHome: dir, config: config() })
  try { await fn(r) } finally { await r.dispose(); rmSync(dir, { recursive: true, force: true }) }
}
function seed(r: ReturnType<typeof createRuntime>, id = 'e1') {
  appendEvent(r.db, event(id))
  const { task } = createTask(r.db, { eventId: id, sessionKey: id, intent: 'reply', mode: 'auto', now: 1000 })
  setTaskStatus(r.db, task.id, 'running', 'crashed', 1000)
  return task
}

test('startup installs Agent before recovery; concurrent recovery never resends', () => fixture(async (r) => {
  seed(r)
  const b = boot()
  await r.start(Promise.resolve(b))
  const avatar = b.avatar.kind === 'mock' ? b.avatar.channel as ReturnType<typeof createMockChannel> : undefined
  assert.equal(avatar?.sent().length, 1)
  assert.equal(avatar?.sent()[0]?.content, '已恢复')
  await Promise.all([r.pipeline.resumeAndRun(), r.pipeline.resumeAndRun()])
  assert.equal(avatar?.sent().length, 1)
}))

test('unavailable Agent leaves recovery queued; composer_not_ready resumes when installed', () => fixture(async (r) => {
  const task = seed(r)
  const b = boot(); b.agent = { available: false, reason: 'test_missing', run: async () => { throw Error('missing') } }
  await r.start(Promise.resolve(b))
  assert.equal((r.db.prepare('SELECT status FROM tasks WHERE id=?').get(task.id) as { status: string }).status, 'queued')
  const waiting = await r.pipeline.ingest(event('waiting'))
  assert.equal(waiting.reason, 'composer_not_ready')
  r.setAgent(boot().agent)
  await r.pipeline.resumeAndRun()
  assert.equal((r.db.prepare('SELECT status FROM tasks WHERE id=?').get(waiting.taskId!) as { status: string }).status, 'sent')
}))

test('pending send becomes uncertain and is never automatically resent', () => fixture(async (r) => {
  const task = seed(r)
  beginSend(r.db, { operationId: `op:${task.id}`, eventId: 'e1', taskId: task.id, target: { kind: 'dm', conversationId: 'e1' }, at: 1000 })
  const b = boot(); await r.start(Promise.resolve(b))
  assert.equal((r.db.prepare('SELECT status FROM sends').get() as { status: string }).status, 'uncertain')
  assert.equal((b.avatar as unknown as { channel: ReturnType<typeof createMockChannel> }).channel.sent().length, 0)
}))

test('dispose stops replacement bus and closes real channels exactly once', () => fixture(async (r) => {
  const b = boot(); let closed = 0
  b.avatar = { kind: 'real', channel: createMockChannel({ role: 'avatar' }), frames: () => 0, close: () => { closed++ } }
  r.setBoot(b)
  const current = r.bus; let stopped = 0
  const stop = current.stop.bind(current); current.stop = () => { stopped++; stop() }
  current.start(60_000); stopped = 0
  await r.dispose(); await r.dispose()
  assert.equal(stopped, 1); assert.equal(closed, 1)
  assert.equal(r.avatar, b.avatar.channel)
  assert.equal((await r.pipeline.ingest(event())).reason, 'runtime_disposed')
}))

test('dispose during bootstrap closes late channels without starting watchers', () => fixture(async (r) => {
  const pending = deferred<BootstrapResult>(); let closed = 0
  const b = boot(); b.owner = { kind: 'real', channel: createMockChannel({ role: 'owner' }), frames: () => 0, close: () => { closed++ } }
  const starting = r.start(pending.promise)
  await r.dispose(); pending.resolve(b); await starting
  assert.equal(closed, 1); assert.equal(r.boot, undefined)
}))

test('dispose drains an in-flight Agent and never sends its late completion', () => fixture(async (r) => {
  const entered = deferred<void>(); const release = deferred<void>()
  const avatar = createMockChannel({ role: 'avatar' }); r.useChannels({ avatar })
  r.setAgent({ available: true, run: async () => { entered.resolve(); await release.promise; return { text: 'late' } } })
  const running = r.pipeline.ingest(event()); await entered.promise
  const stopping = r.dispose(); release.resolve()
  assert.equal((await running).reason, 'runtime_disposed'); await stopping
  assert.equal(avatar.sent().length, 0)
}))

test('tool scopes stay isolated across two DMs, a public comment and a group', { timeout: 5000 }, () => fixture(async (r) => {
  const entered = deferred<void>(); let count = 0
  r.memory.remember({ scope: 'dm:9009', kind: 'fact', text: 'secret alice', importance: 1 })
  r.memory.remember({ scope: 'dm:9010', kind: 'fact', text: 'secret bob', importance: 1 })
  r.memory.remember({ scope: 'group:g1', kind: 'fact', text: 'secret group', importance: 1 })
  const results = new Map<string, string>()
  r.config.features.triggers.ownerWorks.newComment.enabled = true
  r.config.features.triggers.ownerWorks.newComment.mode = 'draft'
  r.config.features.triggers.requireVideoUnderstanding = false
  r.config.features.group.enabled = true
  r.config.features.group.whitelist = ['g1']
  r.setAgent({ available: true, run: async (input) => {
    if (++count === 4) entered.resolve()
    await entered.promise
    const tool = input.tools!.find((tool) => tool.name === 'douyin_recall_memory')!
    results.set(input.sessionKey, JSON.stringify(await tool.handler({ query: 'secret' })))
    return { text: 'SKIP' }
  } })
  await Promise.all([
    r.pipeline.ingest({ ...event('pub'), type: 'comment.created', workId: 'w1', workAuthorId: '1001', commentId: 'c1' }),
    r.pipeline.ingest({ ...event('group'), type: 'group.mention', groupId: 'g1' }),
    r.pipeline.ingest(event('alice')),
    r.pipeline.ingest({ ...event('bob'), actorId: '9010' }),
  ])
  const result = (surface: string) => [...results.entries()].find(([key]) => key.includes(surface))![1]
  assert.doesNotMatch(result(':comment:'), /alice|bob|group/)
  assert.match(result(':dm:alice'), /alice/); assert.doesNotMatch(result(':dm:alice'), /bob|group/)
  assert.match(result(':dm:bob'), /bob/); assert.doesNotMatch(result(':dm:bob'), /alice|group/)
  assert.match(result(':group:'), /group/); assert.doesNotMatch(result(':group:'), /alice|bob/)
}))

test('stopping during a poll drains it without delivering late events or overlapping polls', { timeout: 5000 }, () => fixture(async (r) => {
  const entered = deferred<void>(); const release = deferred<void>(); let polls = 0; let deliveries = 0
  r.useChannels({ avatar: createMockChannel({ role: 'avatar' }) })
  const watcher = r.bus.watchers.find((w) => w.id === 'AvatarDMWatcher')!
  watcher.poll = async () => { polls++; entered.resolve(); await release.promise; return [event()] }
  r.bus.deliver = async () => { deliveries++; return undefined }
  r.bus.start(1)
  // Watcher timers are unref'ed in production; keep this test alive until the first tick.
  const keepAlive = setTimeout(() => {}, 5000)
  try {
    await entered.promise
    await new Promise((resolve) => setTimeout(resolve, 5))
    const stopping = r.dispose(); release.resolve(); await stopping
    assert.equal(polls, 1); assert.equal(deliveries, 0)
  } finally { clearTimeout(keepAlive); release.resolve() }
}))

test('apply unregisters prompt and grouped routes on repeated unload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-apply-')); let registrations = 0; let removals = 0; let promptRemoved = 0
  const paths = new Set<string>()
  const dispose = apply({ dshHome: dir,
    systemPrompt: { variable: () => () => { promptRemoved++ } },
    webServer: { register: (route) => {
      assert.equal(route.kind, 'exact'); assert.ok(!paths.has(route.path)); paths.add(route.path); registrations++
      return () => { paths.delete(route.path); removals++ }
    } },
  })
  try { await dispose(); await dispose(); assert.equal(removals, registrations); assert.equal(promptRemoved, 1) }
  finally { await dispose(); rmSync(dir, { recursive: true, force: true }) }
})


test('观察事件转草稿：复用同一事件，重复操作只生成一份草稿且不会发送', () => fixture(async r => {
  r.config.runtime.mode = 'observe'
  await r.pipeline.ingest(event('draft-from-observed'))
  const id = (r.db.prepare('SELECT id FROM events').get() as {id:string}).id
  const route = r.routes.find(x => x.path === '/api/douyin/inbox/draft')!
  assert.equal((await route.handler({body:{eventId:id}})).status,400)
  r.config.runtime.mode='draft';r.config.features.privateMessage.mode='draft'
  r.pipeline.setCompose(async()=> '收到联调测试')
  assert.equal((await route.handler({body:{eventId:id}})).status,200)
  assert.equal((await route.handler({body:{eventId:id}})).status,200)
  assert.equal((r.db.prepare('SELECT count(*) n FROM events').get() as {n:number}).n,1)
  assert.equal((r.db.prepare('SELECT count(*) n FROM drafts').get() as {n:number}).n,1)
  assert.equal((r.db.prepare('SELECT count(*) n FROM sends').get() as {n:number}).n,0)
}))


test('草稿明确未输入失败可再次批准，重试仍先标记 pending，成功后禁止重复发送', () => fixture(async r => {
  r.config.runtime.mode='draft';r.config.features.privateMessage.mode='draft';r.config.policy.rateLimitEnabled=false
  r.pipeline.setCompose(async()=> '联调回执')
  const avatar=createMockChannel({role:'avatar'})
  let calls=0
  avatar.send=async()=>{
    calls++
    assert.equal((r.db.prepare('SELECT status FROM sends').get() as {status:string}).status,'pending')
    return calls===1?{status:'failed',code:'E_INPUT_NOT_EMPTY',at:1000}:{status:'confirmed',messageId:'live-id',at:1001}
  }
  r.pipeline.useChannels({avatar})
  await r.pipeline.ingest(event('retry-draft'))
  const id=(r.db.prepare('SELECT id FROM drafts').get() as {id:string}).id
  const route=r.routes.find(x=>x.path==='/api/douyin/drafts'&&x.method==='POST')!
  const request={body:{id,action:'approve'}}
  assert.equal((await route.handler(request)).status,200)
  assert.equal((r.db.prepare('SELECT status FROM drafts').get() as {status:string}).status,'send_failed')
  assert.equal((await route.handler(request)).status,200)
  assert.equal((r.db.prepare('SELECT status FROM drafts').get() as {status:string}).status,'sent')
  assert.equal((await route.handler(request)).status,400)
  assert.equal(calls,2)
}))


test('完整上游管理入口保留全部方法清单，observe 拒写真写，Owner 始终只读', () => fixture(async r => {
  const owner=createMockChannel({role:'owner'}),avatar=createMockChannel({role:'avatar'})
  let calls=0
  const api={methods:['dmList','dmSend','like'],commands:['ping','type'],invoke:async()=>{calls++;return {ok:true}}}
  Object.assign(owner,{upstream:api,backend:'upstream'});Object.assign(avatar,{upstream:api,backend:'upstream'})
  r.useChannels({owner,avatar})
  const get=r.routes.find(x=>x.path==='/api/douyin/upstream'&&x.method==='GET')!
  const post=r.routes.find(x=>x.path==='/api/douyin/upstream'&&x.method==='POST')!
  const result=await get.handler({})
  assert.equal((result.body as {items:Array<{methods:string[]}>}).items[0].methods.length,3)
  r.config.runtime.mode='observe'
  assert.equal((await post.handler({body:{role:'avatar',method:'dmSend',args:{confirm:true,dryRun:true}}})).status,400)
  assert.equal((await post.handler({body:{role:'owner',method:'dmSend',args:{confirm:true}}})).status,403)
  assert.equal(calls,0)
  assert.equal((await post.handler({body:{role:'avatar',method:'dmList'}})).status,200)
  assert.equal((await post.handler({body:{role:'avatar',method:'like',args:{dryRun:true}}})).status,200)
  r.config.runtime.mode='approval'
  assert.equal((await post.handler({body:{role:'avatar',method:'dmSend',args:{}}})).status,400)
  assert.equal((await post.handler({body:{role:'avatar',method:'dmSend',args:{confirm:true}}})).status,200)
  assert.equal(calls,3)
}))

test('异步上游关闭完成前不关闭数据库，且重复 dispose 共享同一清理', () => fixture(async r => {
  const pending=deferred<void>(),b=boot();let closes=0
  b.avatar={kind:'real',channel:createMockChannel({role:'avatar'}),frames:()=>0,close:()=>{closes++;return pending.promise}}
  await r.start(Promise.resolve(b))
  const closing=r.dispose()
  assert.equal(r.dispose(),closing)
  assert.doesNotThrow(()=>r.db.prepare('SELECT 1').get())
  assert.equal(closes,1)
  pending.resolve()
  await closing
  assert.throws(()=>r.db.prepare('SELECT 1').get())
}))
