import test from 'node:test'
import assert from 'node:assert/strict'
import { createTiebaLogin } from '../src/modules/tieba-tone/login.js'

const SECRET = 'test-BDUSS_secret-123'
const reply = (value, ok = true) => ({ ok, text: async () => typeof value === 'string' ? value : JSON.stringify(value) })
const qr = { sign: 'server-only-sign', imgurl: '//passport.baidu.com/v2/api/qrcode?token=image' }
function setup(responses) {
  let account = {}
  const calls = [], saved = []
  const login = createTiebaLogin({
    getAccount: () => account,
    saveAccount: async (value) => { account = value; saved.push(value) },
    fetchImpl: async (url, options) => {
      calls.push({ url: new URL(url), options })
      const response = responses.shift()
      if (typeof response === 'function') return response(url, options)
      if (response instanceof Error) throw response
      assert.notEqual(response, undefined, 'unexpected request')
      return reply(response)
    },
  })
  return { login, calls, saved }
}
const failed = (fn) => assert.rejects(fn, (error) => error.message === '贴吧登录请求失败，请重试' && !error.message.includes(SECRET))
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { promise, resolve } }

test('QR start keeps sign/gid server-side and uses fixed HTTPS endpoints', async () => {
  const { login, calls } = setup([`tangram_guid1(${JSON.stringify(qr)});`])
  try {
    const before = Date.now(), result = await login.start()
    assert.deepEqual(Object.keys(result).sort(), ['expiresAt', 'imgurl', 'ok', 'sessionId'])
    assert.match(result.sessionId, /^[a-f0-9-]{36}$/)
    assert.notEqual(result.sessionId.replaceAll('-', '').toUpperCase(), calls[0].url.searchParams.get('gid'))
    assert.equal(result.imgurl, 'https://passport.baidu.com/v2/api/qrcode?token=image')
    assert.ok(result.expiresAt >= before + 120_000)
    assert.equal(calls[0].url.origin, 'https://passport.baidu.com')
    assert.match(calls[0].url.searchParams.get('gid'), /^[0-9A-F]{32}$/)
    assert.equal(calls[0].options.redirect, 'error')
    assert.ok(calls[0].options.signal instanceof AbortSignal)
    assert.equal(calls[0].options.headers.Cookie, undefined)
  } finally { login.dispose() }
})

test('QR images are fetched from the live session as bounded, validated image bytes', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
  const { login, calls } = setup([qr, () => ({
    ok: true, status: 200,
    headers: { get: (name) => name === 'content-type' ? 'image/png' : String(png.length) },
    arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
  })])
  try {
    const session = await login.start()
    const image = await login.image(session.sessionId)
    assert.equal(image.contentType, 'image/png')
    assert.deepEqual(image.buffer, png)
    assert.equal(calls[1].options.redirect, 'manual')
    await assert.rejects(login.image('other-session'))
  } finally { login.dispose() }
})

test('QR bootstrap cookies are reused for the image fetch', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
  const cookie = 'BAIDUID=qr-cookie-value'
  const { login, calls } = setup([
    () => ({ ok: true, text: async () => JSON.stringify(qr), headers: { getSetCookie: () => [`${cookie}; Path=/; Secure`] } }),
    () => ({ ok: false, status: 302, headers: { get: () => 'https://ss0.bdstatic.com/qr' } }),
    () => ({ ok: true, status: 200, headers: { get: (name) => name === 'content-type' ? 'image/png' : String(png.length) }, arrayBuffer: async () => png }),
    { errno: 1 },
  ])
  try {
    const session = await login.start()
    await login.image(session.sessionId)
    assert.equal(calls[1].options.headers.Cookie, cookie)
    assert.equal(calls[2].options.headers.Cookie, undefined)
    assert.equal((await login.poll(session.sessionId)).status, 'waiting')
    assert.equal(calls[3].options.headers.Cookie, cookie)
  } finally { login.dispose() }
})

test('QR image proxy follows only whitelisted HTTPS redirects and rejects non-image bodies', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
  const imageReply = () => ({ ok: true, status: 200, headers: { get: (name) => name === 'content-type' ? 'image/png' : String(png.length) }, arrayBuffer: async () => png })
  const allowed = setup([qr, (_url, options) => {
    assert.equal(options.redirect, 'manual')
    return { ok: false, status: 302, headers: { get: () => 'https://ss0.bdstatic.com/qr' } }
  }, imageReply])
  try { const session = await allowed.login.start(); assert.equal((await allowed.login.image(session.sessionId)).contentType, 'image/png') } finally { allowed.login.dispose() }

  const blocked = setup([qr, () => ({ ok: false, status: 302, headers: { get: () => 'http://127.0.0.1/secret' } })])
  try {
    const session = await blocked.login.start()
    await assert.rejects(blocked.login.image(session.sessionId))
    assert.equal(blocked.calls.length, 2)
  } finally { blocked.login.dispose() }

  const invalid = setup([qr, () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, arrayBuffer: async () => Buffer.from('<html>') })])
  try { const session = await invalid.login.start(); await assert.rejects(invalid.login.image(session.sessionId)) } finally { invalid.login.dispose() }
})

test('unicast waiting/scanned status variants, nested JSON and duplicate polls', async () => {
  const gate = deferred()
  const { login, calls } = setup([qr, () => gate.promise, { errInfo: { no: 0 }, channel_v: '{"status":1}' }, { errno: 0, channel_v: { status: 2 } }, { errno: 0, channel_v: 'broken' }, { errno: 0 }])
  try {
    await login.start()
    const a = login.poll(), b = login.poll()
    assert.equal(a, b)
    gate.resolve(reply({ errno: 1 }))
    assert.equal((await a).status, 'waiting')
    assert.equal(calls.length, 2)
    for (const status of ['scanned', 'waiting', 'scanned', 'waiting']) assert.equal((await login.poll()).status, status)
    assert.equal(calls[1].url.searchParams.get('channel_id'), qr.sign)
  } finally { login.dispose() }
})

test('QR full exchange parses mixed quotes and saves only on server', async () => {
  const { login, saved, calls } = setup([qr, { errno: 0, channel_v: JSON.stringify({ v: 'temporary-bduss' }) }, `callback({"code":"110000",'data':{'session':{'bduss':'${SECRET}','stoken':'stoken-secret','ptoken':'ptoken-secret'},'user':{'username':'Alice','userId':'42','displayName':"Alice's display"}}});`])
  try {
    await login.start()
    const result = await login.poll()
    assert.deepEqual(result, { ok: true, status: 'success', account: { loggedIn: true, username: 'Alice' } })
    assert.equal(saved[0].bduss, SECRET)
    assert.equal(saved[0].stoken, 'stoken-secret')
    assert.equal(saved[0].ptoken, 'ptoken-secret')
    assert.equal(saved[0].uid, '42')
    assert.equal(saved[0].display_name, "Alice's display")
    assert.equal(saved[0].source, 'qrcode')
    assert.equal(calls[2].url.pathname, '/v3/login/main/qrbdusslogin')
    assert.equal(calls[2].url.searchParams.get('bduss'), 'temporary-bduss')
    assert.equal(calls[2].options.headers.Cookie, undefined)
    assert.equal(JSON.stringify(result).includes(SECRET), false)
    assert.deepEqual(await login.poll(), result)
    assert.equal(saved.length, 1)
  } finally { login.dispose() }
})

test('legacy broken stokenList falls back to specific fields without eval', async () => {
  const { login, saved } = setup([qr, { errno: 0, channel_v: { v: 'temporary' } }, `cb({'code':'110000','data':{'session':{'bduss':'${SECRET}','stoken':'token','stokenList': '&quot;broken'unescaped'},'user':{'username':'Bob','userId':'9'}}})`])
  try {
    await login.start()
    assert.equal((await login.poll()).account.username, 'Bob')
    assert.equal(saved[0].bduss, SECRET)
  } finally { login.dispose() }
})

test('QR exchange supports errInfo success and missing profile sync', async () => {
  const { login, saved, calls } = setup([qr, { errno: 0, channel_v: { v: 'temporary' } }, { errInfo: { no: 0 }, data: { session: { bduss: SECRET, stoken: 'token' } } }, { no: 0, data: { user: { id: 8, user_name: 'Carol' } } }])
  try {
    await login.start()
    assert.equal((await login.poll()).account.username, 'Carol')
    assert.equal(saved[0].uid, '8')
    assert.equal(calls[3].url.href, 'https://tieba.baidu.com/mo/q/sync?client_type=2&back=0')
    assert.equal(calls[3].options.headers.Cookie, `BDUSS=${SECRET}; STOKEN=token`)
  } finally { login.dispose() }
})

test('manual login validates BDUSS without trimming, and logout clears account', async () => {
  const { login, saved, calls } = setup([{ no: '0', data: { user: { uid: '7', name: 'Manual' } } }])
  try {
    for (const bad of ['', null, 1, ' token', 'token ', 'a\r\nb', 'a;b', 'a\tb', 'x'.repeat(4097)]) await failed(() => login.manual(bad))
    assert.equal(calls.length, 0)
    assert.deepEqual(await login.manual(SECRET), { ok: true, account: { loggedIn: true, username: 'Manual' } })
    assert.equal(saved[0].source, 'manual')
    assert.equal(calls[0].options.headers.Cookie, `BDUSS=${SECRET}`)
    assert.deepEqual(await login.logout(), { ok: true, account: { loggedIn: false, username: '' } })
    assert.deepEqual(saved[1], {})
    assert.equal((await login.poll()).status, 'expired')
  } finally { login.dispose() }
})

test('manual profile lookup is best effort, including HTTP failures', async () => {
  for (const response of [new Error(SECRET), () => reply(SECRET, false), 'malformed']) {
    const { login, saved } = setup([response])
    try {
      assert.deepEqual(await login.manual(SECRET), { ok: true, account: { loggedIn: true, username: '' } })
      assert.equal(saved[0].bduss, SECRET)
    } finally { login.dispose() }
  }
})

test('disallowed QR URLs and executable JSONP envelopes are rejected', async () => {
  const urls = ['https://evil.example/q', 'https://passport.baidu.com.evil.example/q', 'https://evil.baidu.com/q', 'http://evil.example/q', 'https://user:pass@passport.baidu.com/q', 'https://passport.baidu.com:8443/q', 'javascript:alert(1)', 'https://127.0.0.1/q']
  for (const imgurl of urls) {
    const { login } = setup([{ ...qr, imgurl }])
    try { await failed(() => login.start()) } finally { login.dispose() }
  }
  for (const body of [`cb(${JSON.stringify(qr)});globalThis.compromised=true`, `(()=>${JSON.stringify(qr)})()`, '', '[]']) {
    const { login } = setup([body])
    try { await failed(() => login.start()) } finally { login.dispose() }
  }
  assert.equal(globalThis.compromised, undefined)
})

test('quoted JSONP JSON is parsed as data', async () => {
  const { login } = setup([`cb(${JSON.stringify(JSON.stringify(qr))});`])
  try { assert.equal((await login.start()).ok, true) } finally { login.dispose() }
})

test('HTTP, transport, parse and exchange failures expose only generic errors', async () => {
  for (const response of [() => reply(SECRET, false), new Error(SECRET), `cb({"secret":"${SECRET}"});evil()`, 'x'.repeat(1_000_001)]) {
    const { login } = setup([response])
    try { await failed(() => login.start()) } finally { login.dispose() }
  }
  const { login, saved } = setup([qr, { errno: 0, channel_v: { v: 'temporary' } }, { code: 'bad', data: { session: { bduss: SECRET } } }])
  try { await login.start(); await failed(() => login.poll()); assert.equal(saved.length, 0) } finally { login.dispose() }
})

test('expired QR clears session and never exchanges or persists', async () => {
  const original = Date.now
  const { login, calls } = setup([qr])
  try {
    const result = await login.start()
    Date.now = () => result.expiresAt
    assert.deepEqual(await login.poll(), { ok: true, status: 'expired' })
    assert.equal(calls.length, 1)
  } finally { Date.now = original; login.dispose() }
})

test('dispose and logout prevent an older manual request from saving', async () => {
  for (const operation of ['dispose', 'logout']) {
    const gate = deferred()
    const { login, saved } = setup([() => gate.promise])
    const pending = login.manual(SECRET)
    const rejection = failed(() => pending)
    await login[operation]()
    gate.resolve(reply({ no: 0, data: { user: { name: 'Old' } } }))
    await rejection
    assert.deepEqual(saved, operation === 'logout' ? [{}] : [])
    login.dispose()
    await failed(() => login.start())
    await failed(() => login.poll())
    await failed(() => login.manual(SECRET))
    await failed(() => login.logout())
  }
})

test('new start invalidates an older QR exchange', async () => {
  const gate = deferred()
  const { login, calls, saved } = setup([qr, { errno: 0, channel_v: { v: 'temporary' } }, () => gate.promise, qr])
  try {
    await login.start()
    const pending = login.poll(), rejection = failed(() => pending)
    while (calls.length < 3) await Promise.resolve()
    await login.start()
    gate.resolve(reply({ code: '110000', data: { session: { bduss: SECRET }, user: { username: 'Old' } } }))
    await rejection
    assert.equal(saved.length, 0)
  } finally { login.dispose() }
})

test('request timeout aborts even a fetch that ignores AbortSignal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let signal
  const { login } = setup([(_url, options) => { signal = options.signal; return new Promise(() => {}) }])
  const rejection = failed(() => login.start())
  t.mock.timers.tick(20_000)
  await rejection
  assert.equal(signal.aborted, true)
  login.dispose()
})

test('official HTTP QR images are normalized to HTTPS', async () => {
  for (const imgurl of ['http://passport.baidu.com/q', 'passport.baidu.com/q', 'http://passport.bdimg.com/q']) {
    const { login } = setup([{ ...qr, imgurl }])
    try { assert.match((await login.start()).imgurl, /^https:\/\/(passport\.baidu\.com|passport\.bdimg\.com)\/q$/) }
    finally { login.dispose() }
  }
})

test('only unicast timeout returns waiting and polling can continue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { login } = setup([qr, () => new Promise(() => {}), { errno: 0, channel_v: { status: 1 } }])
  try {
    await login.start()
    const pending = login.poll()
    t.mock.timers.tick(20_000)
    assert.deepEqual(await pending, { ok: true, status: 'waiting' })
    assert.equal((await login.poll()).status, 'scanned')
  } finally { login.dispose() }
})

test('unicast HTTP and parsing failures are generic, not waiting', async () => {
  for (const response of [() => reply('secret', false), 'bad json', new Error(SECRET)]) {
    const { login } = setup([qr, response])
    try { await login.start(); await failed(() => login.poll()) } finally { login.dispose() }
  }
})

test('unicast timeout never turns disposed or expired sessions into waiting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const original = Date.now
  for (const state of ['disposed', 'expired']) {
    const { login } = setup([qr, () => new Promise(() => {})])
    try {
      const { expiresAt } = await login.start()
      const pending = login.poll()
      const rejection = state === 'disposed' ? failed(() => pending) : null
      if (state === 'disposed') login.dispose()
      else Date.now = () => expiresAt
      t.mock.timers.tick(20_000)
      if (rejection) await rejection
      else assert.deepEqual(await pending, { ok: true, status: 'expired' })
    } finally { Date.now = original; login.dispose() }
  }
})

test('single-quoted unicode and escaped apostrophes remain data', async () => {
  const { login, saved } = setup([qr, { errno: 0, channel_v: { v: 'temporary' } }, String.raw`cb({'code':'110000','data':{'session':{'bduss':'valid-token'},'user':{'username':'\u4e2d\u6587','displayName':'O\'Brien'}}})`])
  try {
    await login.start()
    assert.equal((await login.poll()).account.username, '中文')
    assert.equal(saved[0].display_name, "O'Brien")
  } finally { login.dispose() }
})

test('expiry during exchange discards credentials and returns expired', async () => {
  const original = Date.now, gate = deferred()
  const { login, calls, saved } = setup([qr, { errno: 0, channel_v: { v: 'temporary' } }, () => gate.promise])
  try {
    const { expiresAt } = await login.start()
    const pending = login.poll()
    while (calls.length < 3) await Promise.resolve()
    Date.now = () => expiresAt
    gate.resolve(reply({ code: '110000', data: { session: { bduss: SECRET }, user: { username: 'Late' } } }))
    assert.deepEqual(await pending, { ok: true, status: 'expired' })
    assert.equal(saved.length, 0)
  } finally { Date.now = original; login.dispose() }
})

test('malicious session cookies never reach headers or storage', async () => {
  for (const bad of ['bad;cookie', 'bad\r\nHeader:value', 'x'.repeat(4097)]) {
    const { login, saved, calls } = setup([qr, { errno: 0, channel_v: { v: 'temporary' } }, { code: '110000', data: { session: { bduss: SECRET, stoken: bad } } }])
    try {
      await login.start()
      await failed(() => login.poll())
      assert.equal(saved.length, 0)
      assert.equal(calls.length, 3)
    } finally { login.dispose() }
  }
})

test('cancel stops a pending QR exchange from saving credentials', async () => {
  const gate = deferred()
  const { login, calls, saved } = setup([qr, { errno: 0, channel_v: { v: 'temporary' } }, () => gate.promise])
  try {
    const { sessionId } = await login.start()
    const pending = login.poll(sessionId), rejection = failed(() => pending)
    while (calls.length < 3) await Promise.resolve()
    assert.deepEqual(login.cancel(sessionId), { ok: true })
    gate.resolve(reply({ code: '110000', data: { session: { bduss: SECRET }, user: { username: 'Cancelled' } } }))
    await rejection
    assert.equal(saved.length, 0)
    assert.deepEqual(await login.poll(sessionId), { ok: true, status: 'expired' })
  } finally { login.dispose() }
})

test('old session poll/cancel cannot operate on the new QR session', async () => {
  const gate = deferred()
  const { login, calls, saved } = setup([qr, qr, () => gate.promise])
  try {
    const old = await login.start(), current = await login.start()
    assert.notEqual(old.sessionId, current.sessionId)
    const pending = login.poll(current.sessionId)
    assert.deepEqual(await login.poll(old.sessionId), { ok: true, status: 'expired' })
    assert.deepEqual(login.cancel(old.sessionId), { ok: true })
    assert.deepEqual(login.cancel(undefined), { ok: true })
    assert.equal(login.poll(current.sessionId), pending)
    assert.equal(calls.length, 3)
    assert.equal(calls[2].options.signal.aborted, false)
    gate.resolve(reply({ errno: 0, channel_v: { status: 1 } }))
    assert.deepEqual(await pending, { ok: true, status: 'scanned' })
    assert.equal(saved.length, 0)
  } finally { login.dispose() }
})

test('cancel never logs out an already logged-in account', async () => {
  const { login, saved } = setup([{ no: 0, data: { user: { name: 'Existing' } } }, qr])
  try {
    await login.manual(SECRET)
    const { sessionId } = await login.start()
    assert.deepEqual(login.cancel(sessionId), { ok: true })
    assert.equal(saved.length, 1)
    assert.deepEqual(await login.poll(sessionId), { ok: true, status: 'expired' })
    assert.deepEqual(await login.poll(), { ok: true, status: 'success', account: { loggedIn: true, username: 'Existing' } })
  } finally { login.dispose() }
})

test('custom user agent is read per request and invalid header values fall back', async () => {
  let userAgent = 'Tieba-Test/1.0 (Node)', observed
  const login = createTiebaLogin({
    getAccount: () => ({}), saveAccount: () => {}, getUserAgent: () => userAgent,
    fetchImpl: async (_url, options) => { observed = options.headers['User-Agent']; return reply(qr) },
  })
  try {
    await login.start()
    assert.equal(observed, userAgent)
    for (const bad of ['injected\r\nCookie: secret', '', '   ', '中文', 'x'.repeat(1025), null]) {
      userAgent = bad
      await login.start()
      assert.equal(observed, 'Mozilla/5.0')
    }
    userAgent = 'x'.repeat(1024)
    await login.start()
    assert.equal(observed, userAgent)
  } finally { login.dispose() }
})

test('saveAccount/getAccount failures do not disclose credentials', async () => {
  const login = createTiebaLogin({ getAccount() { throw new Error(SECRET) }, saveAccount() { throw new Error(SECRET) }, fetchImpl: async () => reply({ no: 1 }) })
  await failed(() => login.poll())
  await failed(() => login.manual(SECRET))
  await failed(() => login.logout())
  login.dispose()
})
