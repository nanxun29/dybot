import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../../src/store/db.ts'
import { createProcessRunner } from '../../src/media/runner.ts'
import { createProfileStore } from '../../src/agent/profile.ts'
import { extractWithRefiner } from '../../src/agent/extract.ts'
import { renderConsole } from '../../src/web/panel.ts'
import { createRoutes } from '../../src/web/routes.ts'
import { DEFAULT_CONFIG } from '../../src/config/schema.ts'

test('进程执行器：真实 spawn，能拿到退出码与 stderr', async () => {
  const runner = createProcessRunner({ command: process.execPath, timeoutMs: 15_000 })
  const ok = await runner.run(['-e', 'console.log("hi"); console.error("warn")'])
  assert.equal(ok.code, 0)
  assert.match(ok.stdout, /hi/)
  assert.match(ok.stderr, /warn/)

  const bad = await runner.run(['-e', 'process.exit(3)'])
  assert.equal(bad.code, 3)
})

test('进程执行器：超时会被强杀并返回 124', async () => {
  const runner = createProcessRunner({ command: process.execPath, timeoutMs: 300 })
  const r = await runner.run(['-e', 'setTimeout(()=>{}, 10000)'])
  assert.equal(r.code, 124)
})

test('进程执行器：命令不存在返回 127，不抛异常', async () => {
  const runner = createProcessRunner({ command: 'definitely-not-a-real-binary-xyz', timeoutMs: 2000 })
  const r = await runner.run([])
  assert.equal(r.code, 127)
})

test('人物档案：事实去重、自动摘要、关系保留', () => {
  const db = openDb(':memory:')
  const store = createProfileStore(db)

  const a = store.upsert({ uid: '9009', facts: ['用户自称：小林', '用户所在地：深圳'], now: 1 })
  assert.ok(a.summary && a.summary.includes('深圳'))

  const b = store.upsert({ uid: '9009', facts: ['用户自称：小林', '用户喜欢：数码'], relation: 'trusted', now: 2 })
  assert.equal(b.facts.length, 3, '重复事实不得重复入库')
  assert.equal(b.relation, 'trusted')

  const c = store.upsert({ uid: '9009', facts: [], now: 3 })
  assert.equal(c.relation, 'trusted', '后续更新不应抹掉已有关系')
  assert.equal(store.list().length, 1)
  assert.equal(store.forget('9009'), true)
  assert.equal(store.get('9009'), undefined)
})

test('人物档案：事实最多保留 50 条，超了丢最旧的', () => {
  const db = openDb(':memory:')
  const store = createProfileStore(db)
  for (let i = 0; i < 60; i += 1) store.upsert({ uid: 'u1', facts: [`事实${i}`], now: i })
  const p = store.get('u1')!
  assert.equal(p.facts.length, 50)
  assert.equal(p.facts[0], '事实10')
  assert.equal(p.facts.at(-1), '事实59')
})

test('两段式抽取：refiner 可补充候选，结果去重且不超过上限', async () => {
  const base = await extractWithRefiner('我叫小林')
  assert.ok(base.some((c) => c.text === '用户自称：小林'))

  const refined = await extractWithRefiner('我叫小林，最近在折腾抖音机器人', async (_t, b) => [
    ...b,
    { kind: 'fact', text: '用户在折腾抖音机器人', importance: 0.7, rule: 'llm' },
    { kind: 'fact', text: '用户自称：小林', importance: 0.9, rule: 'dup' },
  ])
  const texts = refined.map((c) => c.text)
  assert.ok(texts.includes('用户在折腾抖音机器人'))
  assert.equal(texts.filter((t) => t === '用户自称：小林').length, 1)
})

test('控制台：自带全部页签与 API 路径，且不依赖外部 CDN', () => {
  const html = renderConsole()
  for (const tab of ['总览', '自动化设置', '收件箱', '人格', '记忆', '能力清单']) {
    assert.ok(html.includes(tab), `缺少页签：${tab}`)
  }
  assert.ok(html.includes("'/api/douyin'"), '必须声明统一的 API 前缀')
  for (const ep of ['/dashboard', '/inbox', '/config', '/persona', '/memory', '/capabilities']) {
    assert.ok(html.includes(ep), `控制台未调用接口：${ep}`)
  }
  assert.equal(/https?:\/\/cdn|unpkg|jsdelivr/.test(html), false, '控制台不应依赖外部资源')
})

test('控制台路由：返回 HTML 且声明 contentType', async () => {
  const db = openDb(':memory:')
  const routes = createRoutes({ db, getConfig: () => structuredClone(DEFAULT_CONFIG) })
  const route = routes.find((r) => r.path === '/console')!
  const res = await route.handler({})
  assert.equal(res.status, 200)
  assert.equal(res.contentType, 'text/html; charset=utf-8')
  assert.ok(String(res.body).startsWith('<!doctype html>'))
})
