import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import tiebaTone, { cleanForumText, scheduleSlot } from '../src/modules/tieba-tone/index.js'
import { BUILTINS } from '../src/modules/index.js'
import { createModules } from '../src/core/modules.js'
import { normalize, publicConfig, mergeFromPanel } from '../src/core/config.js'

function harness(t, cfg = {}, ask = async () => '口语化、短句。\n```json\n{"quotes":["这是一条有效楼层发言"]}\n```') {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-tieba-'))
  const routes = new Map(), commands = [], contexts = [], timers = [], disposers = [], requests = []
  const settings = { ...tiebaTone.defaults, forums: 'example-forum', postsPerForum: 1, commentsPerPost: 1, requestInterval: 500, ...cfg }
  const original = globalThis.fetch
  let threadId = 1
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options })
    if (String(url) === 'https://passport.baidu.com/qr') {
      const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
      return { ok: true, status: 200, headers: { get: (name) => name === 'content-type' ? 'image/png' : String(png.length) }, arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) }
    }
    return {
      ok: true,
      text: async () => JSON.stringify(String(url).includes('getqrcode') ? { sign: 'private-qr-sign', imgurl: 'https://passport.baidu.com/qr' } : { errno: 1 }),
      json: async () => ({ error_code: 0, data: String(url).includes('/frs/')
        ? { thread_list: [{ id: 99, is_top: '1' }, { id: threadId, is_top: '0', abstract: [{ type: 0, text: '这是一条有效主题发言' }] }] }
        : { post_list: [{ content: [{ type: 0, text: '这是一条有效楼层发言' }] }] },
      }),
    }
  }
  const api = {
    dataDir: (...parts) => join(dir, ...parts), settings: () => settings,
    saveSettings: (patch) => Object.assign(settings, patch), config: () => ({ ownerQQ: '1' }), ask,
    context: (fn) => contexts.push(fn), command: (c) => commands.push(c), route: (path, handler) => routes.set(path, handler),
    every: (ms, fn) => timers.push({ ms, fn }), later: (ms, fn) => timers.push({ ms, fn }), onDispose: (fn) => disposers.push(fn),
    core: { http: { body: async (req) => req.body, query: (req) => req.query || {}, send: (res, code, body, type) => Object.assign(res, { statusCode: code, body, type }) }, listModels: async () => [{ provider: 'p', model: 'm', name: '模型' }] },
    log: { warn() {}, info() {} },
  }
  const exported = tiebaTone.setup(api)
  t.after(() => { disposers.forEach((fn) => fn()); globalThis.fetch = original; assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + '/')); rmSync(dir, { recursive: true, force: true }) })
  return { api, exported, routes, commands, contexts, timers, settings, dir, requests, nextThread: () => { threadId++ }, stop: () => disposers.forEach((fn) => fn()), command: (arg) => commands[0].run(arg), post: (path, body = {}) => routes.get('/tieba-tone/' + path)({ method: 'POST', body }), status: () => routes.get('/tieba-tone/status')() }
}

test('builtin settings and panel load through module kernel; forks include login and panel', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-tieba-kernel-'))
  const previousDir = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  let config = normalize({ safeMode: false, modules: {}, ext: { 'tieba-tone': { bduss: 'builtin-secret-value' } } })
  const logger = { info() {}, warn() {}, error() {}, child() { return this } }
  const mods = createModules({ ctx: {}, core: {}, getConfig: () => config, setConfig: (c) => { config = c }, logger, version: 'test', builtins: [tiebaTone] })
  t.after(() => { mods.dispose(); if (previousDir === undefined) delete process.env.AURABOT_DATA_DIR; else process.env.AURABOT_DATA_DIR = previousDir; assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + '/')); rmSync(dir, { recursive: true, force: true }) })
  await mods.sync()
  const status = mods.status()[0]
  assert.equal(status.running, 'builtin')
  assert.equal(publicConfig(config).ext['tieba-tone'].bduss, '')
  assert.equal(publicConfig(config).ext['tieba-tone'].bdussSet, true)
  assert.equal(mergeFromPanel(config, { ext: { 'tieba-tone': { bduss: '' } } }).ext['tieba-tone'].bduss, 'builtin-secret-value')
  assert.equal(status.keepPanel, true)
  assert.equal(status.tab, '')
  assert.equal(status.settings.length, 0)
  assert.equal(tiebaTone.settingsInPanel, true)
  assert.ok(!tiebaTone.settings.some((field) => field.key === 'enabled'))
  assert.equal(status.panel, true)
  assert.match(mods.panelSource('tieba-tone'), /return function TiebaTonePanel/)
  assert.equal(mods.hasRoute('/aurabot/api/tieba-tone/login/qr'), true)
  const forked = mods.fork('tieba-tone')
  assert.equal(forked.ok, true)
  assert.match(readFileSync(join(forked.dir, 'index.mjs'), 'utf8'), /from '.\/login.js'/)
  assert.match(readFileSync(join(forked.dir, 'login.js'), 'utf8'), /createTiebaLogin/)
  assert.match(readFileSync(join(forked.dir, 'panel.js'), 'utf8'), /return function TiebaTonePanel/)
})

test('Tieba Tone is registered and cleans forum text', () => {
  assert.ok(BUILTINS.some((module) => module.id === 'tieba-tone'))
  assert.equal(cleanForumText(' <b>这是一段有效的贴吧发言</b> https://example.com '), '这是一段有效的贴吧发言')
  assert.equal(cleanForumText('顶'), '')
})

test('check signs mobile requests and never returns credentials', async (t) => {
  const h = harness(t, { bduss: 'SECRET_BDUSS_VALUE' })
  const result = await h.routes.get('/tieba-tone/check')()
  assert.equal(result.connected, true)
  assert.equal(h.requests.length, 1)
  assert.match(h.requests[0].url, /^https:\/\/tieba\.baidu\.com\/c\/f\/frs\/page$/)
  assert.equal(h.requests[0].options.method, 'POST')
  assert.match(String(h.requests[0].options.body), /sign=[a-f0-9]{32}/)
  assert.equal(JSON.stringify(await h.status()).includes('SECRET_BDUSS_VALUE'), false)
  assert.deepEqual((await h.status()).account, { loggedIn: true, username: '' })
  assert.equal((await h.post('logout')).ok, true)
  assert.equal((await h.status()).account.loggedIn, false)
})

test('QR image route serves validated same-origin image bytes only for the live session', async (t) => {
  const h = harness(t)
  const qr = await h.post('login/qr')
  const response = {}
  await h.routes.get('/tieba-tone/login/qr/image')({ method: 'GET', headers: {}, query: { sessionId: qr.sessionId } }, response)
  assert.equal(response.statusCode, 200)
  assert.equal(response.type, 'image/png')
  assert.deepEqual(response.body, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]))
  const denied = {}
  await h.routes.get('/tieba-tone/login/qr/image')({ method: 'GET', headers: { origin: 'https://evil.example', host: 'aurabot.example' }, query: { sessionId: qr.sessionId } }, denied)
  assert.equal(denied.statusCode, 403)
  const missing = {}
  await h.routes.get('/tieba-tone/login/qr/image')({ method: 'GET', headers: {}, query: { sessionId: 'wrong-session' } }, missing)
  assert.equal(missing.statusCode, 502)
})

test('QR, directed cancellation, manual login and logout routes use the login client', async (t) => {
  const h = harness(t)
  const qr = await h.post('login/qr')
  assert.equal(qr.ok, true)
  assert.ok(qr.sessionId)
  assert.equal((await h.post('login/poll', { sessionId: qr.sessionId })).status, 'waiting')
  assert.equal((await h.post('login/cancel', { sessionId: qr.sessionId })).ok, true)
  assert.equal((await h.post('login/poll', { sessionId: qr.sessionId })).status, 'expired')
  assert.equal((await h.post('login/manual', { bduss: 'manual-test-secret' })).ok, true)
  assert.equal((await h.status()).account.loggedIn, true)
  assert.equal(JSON.stringify(await h.status()).includes('manual-test-secret'), false)
  assert.equal((await h.post('logout')).ok, true)
  assert.equal((await h.status()).account.loggedIn, false)
})

test('learn, show, reset, forums and live injection settings', async (t) => {
  let opts
  const h = harness(t, { learningModel: '{"provider":"p","model":"m"}' }, async (o) => { opts = o; return '短句表达。\n```json\n{"quotes":["这是一条有效楼层发言","伪造原句"]}\n```' })
  assert.match(await h.command(''), /贴吧风格/)
  assert.match(await h.command('help'), /forum/)
  assert.match(await h.command('forum add 测试吧'), /测试吧/)
  await h.command('forum del 测试吧')
  assert.equal(h.settings.forums, 'example-forum')
  assert.match(await h.command('learn'), /学习完成：2 条样本/)
  assert.deepEqual(opts.cfg.model, { provider: 'p', model: 'm' })
  const status = await h.status()
  assert.equal(status.corpus.samples.length, 2)
  assert.equal(status.corpus.samples[1].tid, '1')
  assert.deepEqual(status.corpus.quotes, ['这是一条有效楼层发言'])
  assert.match(await h.command('show'), /短句表达/)
  assert.match(h.contexts[0]({ chat: { kind: 'private' } }), /代表性发言参考/)
  assert.equal(h.contexts[0]({ chat: { kind: 'system' } }), '')
  h.settings.maxQuotes = 0
  assert.doesNotMatch(h.contexts[0]({ chat: { kind: 'group' } }), /代表性发言参考/)
  h.settings.autoApply = false
  assert.equal(h.contexts[0]({ chat: { kind: 'private' } }), '')
  h.settings.autoApply = true
  assert.equal(h.settings.autoApply, true)
  assert.equal((await h.post('reset')).ok, true)
  assert.equal((await h.status()).corpus.profile, '')
  assert.equal(h.contexts[0]({ chat: { kind: 'private' } }), '')
  assert.equal((await h.routes.get('/tieba-tone/reset')({ method: 'GET' })).ok, false)
  assert.equal((await h.routes.get('/tieba-tone/reset')({ method: 'POST', headers: { origin: 'https://other.example', host: '127.0.0.1:1234' } })).ok, false)
  assert.match(await h.command('unknown'), /help|status/)
})

test('scheduled daily/hourly slots respect Shanghai time and midnight', () => {
  const cfg = { scheduleMode: 'daily', dailyHour: 3, timeZone: 'Asia/Shanghai' }
  assert.equal(scheduleSlot(cfg, Date.parse('2026-11-02T18:59:00Z')), '')
  assert.equal(scheduleSlot(cfg, Date.parse('2026-11-02T19:00:00Z')), '2026-11-03')
  assert.equal(scheduleSlot({ ...cfg, dailyHour: 0 }, Date.parse('2026-11-02T16:00:00Z')), '2026-11-03')
  assert.notEqual(scheduleSlot({ scheduleMode: 'hourly' }, 0), scheduleSlot({ scheduleMode: 'hourly' }, 3600000))
})

test('scheduler is off by default, persists daily slot and prevents duplicate attempts', async (t) => {
  const h = harness(t)
  assert.ok(h.timers.some((v) => v.ms === 30000))
  const now = Date.parse('2026-11-03T04:00:00+08:00')
  await h.exported.tick(now)
  assert.equal(h.requests.length, 0)
  h.settings.scheduleEnabled = true
  await h.exported.tick(now)
  const count = h.requests.length
  assert.ok(count > 0)
  await h.exported.tick(now + 30000)
  assert.equal(h.requests.length, count)
  const persisted = JSON.parse(readFileSync(join(h.dir, 'state.json'), 'utf8'))
  assert.equal(persisted.lastSlot, '2026-11-03')
  assert.equal((await h.status()).running, false)
})

test('learning lock blocks duplicate runs and reset, disposal cancels pending work', async (t) => {
  const h = harness(t)
  const learning = h.exported.crawl()
  await assert.rejects(h.exported.crawl(), /已有学习任务/)
  assert.equal((await h.post('reset')).ok, false)
  // The module-level extension toggle is the sole on/off switch; disposal aborts work.
  const stopped = assert.rejects(learning, /模块已停止/)
  h.stop()
  await stopped
})

test('failed model calls preserve corpus and do not leak secrets into logs', async (t) => {
  let fail = false
  const h = harness(t, { bduss: 'test-secret-credential' }, async () => { if (fail) throw new Error('failed test-secret-credential'); return '语言风格指南' })
  await h.exported.crawl()
  fail = true
  h.nextThread()
  await assert.rejects(h.exported.crawl(), /failed \*\*\*/)
  const s = await h.status()
  assert.equal(s.corpus.profile, '语言风格指南')
  assert.equal(s.running, false)
  assert.equal(JSON.stringify(s).includes('test-secret-credential'), false)
  assert.equal(s.corpus.pendingSamples.length, 2)
  fail = false
  await h.exported.crawl()
  assert.deepEqual((await h.status()).corpus.pendingSamples, [])
  const requests = h.requests.length
  assert.equal((await h.exported.crawl()).skipped, true)
  assert.equal(h.requests.length - requests, 1) // duplicate threads do not fetch floors
})

test('a failing forum does not discard samples from other forums', async (t) => {
  const h = harness(t, { forums: 'broken,working' })
  const fetchPage = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    if (new URLSearchParams(options.body).get('kw') === 'broken') throw new Error('temporary upstream failure')
    return fetchPage(url, options)
  }
  const result = await h.exported.crawl()
  assert.equal(result.sampleCount, 2)
  assert.equal(result.samples[0].forum, 'working')
  assert.match((await h.status()).logs.map((entry) => entry.message).join('\n'), /broken.*列表读取失败/)
})
