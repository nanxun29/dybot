import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/modules/tieba-tone/panel.js', import.meta.url), 'utf8')
const snapshot = () => ({
  ok: true, enabled: true, running: false, settings: { forums: '测试吧', autoApply: true },
  corpus: { profile: '<script>原样文本</script>', quotes: ['<img onerror=alert(1)>'], sampleCount: 12, learnedAt: '2026-01-01T00:00:00Z' },
  logs: [{ time: '2026-01-01T00:00:00Z', level: 'info', message: '<b>完成</b>' }], account: { loggedIn: true, username: '测试用户' },
})

function mount(handler, panelSettings = {}) {
  const hooks = [], effects = [], timers = new Map(), calls = [], notices = [], saves = []
  let cursor = 0, nextTimer = 0, tree
  const React = {
    Fragment: 'fragment',
    createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false) } },
    useState(value) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = typeof value === 'function' ? value() : value
      return [hooks[i], (v) => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v }]
    },
    useRef(value) { const i = cursor++; return hooks[i] ||= { current: value } },
    useEffect(fn, deps) {
      const i = cursor++, old = hooks[i]
      if (!old || deps.some((dep, j) => !Object.is(dep, old.deps[j]))) {
        effects.push(() => { old?.cleanup?.(); hooks[i] = { deps, cleanup: fn() } })
      }
    },
  }
  const call = async (path, body) => { calls.push([path, body]); return handler(path, body) }
  const factory = vm.runInNewContext('(function(React,h,ui,call){' + source + '\n})', {
    URL, Date, setTimeout: (fn) => { timers.set(++nextTimer, fn); return nextTimer }, clearTimeout: (id) => timers.delete(id),
  })
  const Panel = factory(React, React.createElement, Object.fromEntries(['Card', 'Btn', 'Row', 'Empty'].map((x) => [x, x])), call)
  const text = (node) => typeof node === 'object' && node ? node.children.map(text).join(' ') : String(node ?? '')
  const nodes = (node = tree) => !node || typeof node !== 'object' ? [] : [node, ...nodes(node.props.right || null), ...node.children.flatMap((x) => nodes(x))]
  const render = () => {
    cursor = 0
    tree = Panel({ toast: (message) => notices.push(message), settings: { ...panelSettings }, save: async (patch) => saves.push(patch) })
    for (const node of nodes()) if (node.props.ref && !node.props.ref.current) node.props.ref.current = { value: '' }
    effects.splice(0).forEach((fn) => fn())
    return tree
  }
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); render() }
  const click = async (label) => {
    const node = nodes().find((n) => n.type === 'Btn' && text(n) === label)
    assert.ok(node, `button ${label}`)
    assert.equal(Boolean(node.props.disabled), false, `enabled ${label}`)
    await node.props.onClick()
    await flush()
  }
  render()
  return {
    render, flush, click, nodes, text: () => text(tree), calls, notices, saves, timers,
    tick: async () => { const pending = [...timers.values()]; timers.clear(); for (const fn of pending) await fn(); await flush() },
    unmount: () => hooks.forEach((hook) => hook?.cleanup?.()),
  }
}

function backend(path) {
  if (path.endsWith('/status')) return snapshot()
  if (path.endsWith('/models')) return { ok: true, list: [{ provider: 'p', model: 'm', name: '学习模型甲' }] }
  return { ok: true }
}

test('tieba panel renders corpus as text, delegates settings, and uses agreed GET/POST paths', async () => {
  const app = mount(backend)
  await app.flush()
  assert.match(app.text(), /测试吧.*12 条样本/)
  assert.match(app.text(), /<script>原样文本<\/script>/)
  assert.ok(app.nodes().some((n) => n.type === 'input' && n.props.type === 'number'))
  assert.ok(!app.nodes().some((n) => n.props.dangerouslySetInnerHTML))
  await app.click('立即学习')
  assert.ok(app.calls.some(([path, body]) => path === '/tieba-tone/learn' && body && Object.keys(body).length === 0))
  await app.click('清空语料')
  assert.ok(!app.calls.some(([path]) => path.endsWith('/reset')))
  await app.click('确认清空语料')
  assert.ok(app.calls.some(([path]) => path === '/tieba-tone/reset'))
  const select = app.nodes().filter((n) => n.type === 'select').at(-1)
  select.props.onChange({ target: { value: '{"provider":"p","model":"m"}' } })
  app.render()
  await app.click('保存设置')
  assert.equal(app.saves[0]?.learningModel, '{"provider":"p","model":"m"}')
  await app.click('退出登录')
  await app.click('确认退出登录')
  assert.ok(app.calls.some(([path, body]) => path === '/tieba-tone/logout' && body))
  app.unmount()
  assert.equal(app.timers.size, 0)
})

test('editing the target forum survives parent rerenders with equivalent settings objects', async () => {
  const app = mount(backend, { forums: '原始吧' })
  await app.flush()
  const forum = () => app.nodes().filter((node) => node.type === 'input' && node.props.type === 'text')[1]
  assert.equal(forum().props.value, '原始吧')
  forum().props.onChange({ target: { value: '贴吧甲,贴吧乙' } })
  await app.flush()
  app.render()
  assert.equal(forum().props.value, '贴吧甲,贴吧乙')
  await app.click('保存设置')
  assert.equal(app.saves[0]?.forums, '贴吧甲,贴吧乙')
  app.unmount()
})

test('manual BDUSS is password-only, cleared before submission, and excluded from failures', async () => {
  let app, submitted
  app = mount((path, body) => {
    if (path.endsWith('/manual')) {
      submitted = body.bduss
      assert.equal(app.nodes().find((n) => n.type === 'input' && n.props.type === 'password').props.ref.current.value, '')
      throw new Error(body.bduss)
    }
    return backend(path)
  })
  await app.flush()
  const input = app.nodes().find((n) => n.type === 'input' && n.props.type === 'password')
  assert.equal(input.props.type, 'password')
  input.props.ref.current.value = 'test-sensitive-value'
  await app.click('保存并登录')
  assert.equal(submitted, 'test-sensitive-value')
  assert.ok(!app.notices.join('').includes(submitted))
  assert.ok(!app.text().includes(submitted))
  input.props.ref.current.value = 'BDUSS=bad; other=value'
  const count = app.calls.length
  await app.click('保存并登录')
  assert.equal(app.calls.length, count)
  app.unmount()
})

test('QR polls sequentially, stops at success, and releases timers on unmount', async () => {
  let polls = 0
  const app = mount((path) => {
    if (path.endsWith('/qr')) return { ok: true, sessionId: 'qr-session-test', imgurl: 'https://passport.baidu.com/qr/test', expiresAt: Date.now() + 60000 }
    if (path.endsWith('/poll')) return { ok: true, status: ++polls === 1 ? 'scanned' : 'success' }
    return backend(path)
  })
  await app.flush()
  await app.click('获取登录二维码')
  assert.equal(app.nodes().filter((n) => n.type === 'img').length, 1)
  const qrImage = app.nodes().find((n) => n.type === 'img')
  assert.match(qrImage.props.src, /^\/aurabot\/api\/tieba-tone\/login\/qr\/image\?sessionId=qr-session-test$/)
  assert.doesNotMatch(qrImage.props.src, /^https:\/\//)
  await app.tick()
  assert.match(app.text(), /已扫码/)
  await app.tick()
  assert.match(app.text(), /登录成功/)
  await app.tick()
  assert.equal(polls, 2)
  assert.ok(app.calls.filter(([path]) => path.endsWith('/poll')).every(([, body]) => body.sessionId === 'qr-session-test'))
  app.unmount()
  assert.ok(!app.calls.some(([path]) => path.endsWith('/cancel')))
  assert.equal(app.timers.size, 0)
})

test('QR image load errors remain visible beside the same-origin image', async () => {
  const app = mount((path) => path.endsWith('/qr')
    ? { ok: true, sessionId: 'qr-session-test', imgurl: 'https://passport.baidu.com/qr/test', expiresAt: Date.now() + 60000 }
    : backend(path))
  await app.flush()
  await app.click('获取登录二维码')
  const image = app.nodes().find((node) => node.type === 'img')
  image.props.onError()
  await app.flush()
  assert.match(app.text(), /二维码图片加载失败/)
  app.unmount()
})

for (const status of ['expired', 'error']) {
  test(`QR stops polling on ${status}`, async () => {
    let polls = 0
    const app = mount((path) => path.endsWith('/qr')
      ? { ok: true, sessionId: 'qr-session-test', imgurl: 'https://passport.baidu.com/qr/test', expiresAt: Date.now() + 60000 }
      : path.endsWith('/poll') ? (polls++, { ok: true, status }) : backend(path))
    await app.flush()
    await app.click('获取登录二维码')
    await app.tick()
    await app.tick()
    assert.equal(polls, 1)
    assert.equal(app.nodes().filter((n) => n.type === 'img').length, 0)
    app.unmount()
  })
}

test('cancel ignores a late QR response and active QR unmount clears timers', async () => {
  let resolveQr
  const app = mount((path) => path.endsWith('/qr') ? new Promise((resolve) => { resolveQr = resolve }) : backend(path))
  await app.flush()
  const pending = app.click('获取登录二维码')
  app.render()
  await app.click('取消扫码')
  resolveQr({ ok: true, sessionId: 'qr-session-test', imgurl: 'https://passport.baidu.com/qr/test', expiresAt: Date.now() + 60000 })
  await pending
  assert.equal(app.nodes().filter((n) => n.type === 'img').length, 0)
  assert.match(app.text(), /已取消扫码登录/)
  assert.equal(app.calls.find(([path]) => path.endsWith('/cancel'))?.[1].sessionId, 'qr-session-test')
  app.unmount()
  assert.equal(app.timers.size, 0)

  const active = mount((path) => path.endsWith('/qr')
    ? { ok: true, sessionId: 'qr-session-test', imgurl: 'https://passport.baidu.com/qr/test', expiresAt: Date.now() + 60000 } : backend(path))
  await active.flush()
  await active.click('获取登录二维码')
  assert.equal(active.timers.size, 2)
  active.unmount()
  assert.equal(active.timers.size, 0)
  assert.equal(active.calls.find(([path]) => path.endsWith('/cancel'))?.[1].sessionId, 'qr-session-test')
})

test('QR cancellation targets only its own session on replace, manual login and late unmount', async () => {
  let nextId = 0
  const app = mount((path) => path.endsWith('/qr')
    ? { ok: true, sessionId: 'session-' + ++nextId, imgurl: 'https://passport.baidu.com/qr/test', expiresAt: Date.now() + 60000 } : backend(path))
  await app.flush()
  await app.click('获取登录二维码')
  await app.click('重新获取二维码')
  assert.equal(app.calls.filter(([path]) => path.endsWith('/cancel')).map(([, body]) => body.sessionId).join(','), 'session-1')
  app.nodes().find((n) => n.type === 'input' && n.props.type === 'password').props.ref.current.value = 'manual-value'
  await app.click('保存并登录')
  assert.equal(app.calls.filter(([path]) => path.endsWith('/cancel')).map(([, body]) => body.sessionId).join(','), 'session-1,session-2')
  app.unmount()
  assert.equal(app.calls.filter(([path]) => path.endsWith('/cancel')).length, 2)

  let finish
  const late = mount((path) => path.endsWith('/qr') ? new Promise((resolve) => { finish = resolve }) : backend(path))
  await late.flush()
  const pending = late.click('获取登录二维码')
  late.unmount()
  finish({ ok: true, sessionId: 'late-session', imgurl: 'https://passport.baidu.com/qr/test', expiresAt: Date.now() + 60000 })
  await pending
  assert.equal(late.calls.find(([path]) => path.endsWith('/cancel'))?.[1].sessionId, 'late-session')
})

test('QR accepts only the exact backend HTTPS image hosts and default port', async () => {
  for (const host of ['passport.baidu.com', 'passport.bdimg.com', 'ss0.bdstatic.com', 'ss1.bdstatic.com', 'ss2.bdstatic.com']) {
    const app = mount((path) => path.endsWith('/qr')
      ? { ok: true, sessionId: 'qr-session-test', imgurl: `https://${host}/qr/test`, expiresAt: Date.now() + 60000 } : backend(path))
    await app.flush()
    await app.click('获取登录二维码')
    assert.equal(app.nodes().filter((n) => n.type === 'img').length, 1, host)
    app.unmount()
  }
  for (const imgurl of ['https://other.baidu.com/qr', 'https://baidu.com/qr', 'https://evil.passport.baidu.com/qr',
    'https://passport.baidu.com:8443/qr', 'http://passport.baidu.com/qr', 'https://user:pass@passport.baidu.com/qr']) {
    const app = mount((path) => path.endsWith('/qr') ? { ok: true, sessionId: 'qr-session-test', imgurl, expiresAt: Date.now() + 60000 } : backend(path))
    await app.flush()
    await app.click('获取登录二维码')
    assert.equal(app.nodes().filter((n) => n.type === 'img').length, 0, imgurl)
    app.unmount()
  }
})

test('overview shows disabled, hourly and daily schedule details', async () => {
  for (const [settings, expected] of [
    [{ scheduleEnabled: false }, /未开启/],
    [{ scheduleEnabled: true, scheduleMode: 'hourly', timeZone: 'UTC' }, /每小时 · UTC/],
    [{ scheduleEnabled: true, scheduleMode: 'daily', dailyHour: 9, timeZone: 'Asia/Shanghai' }, /每天 09:00 · Asia\/Shanghai/],
  ]) {
    const app = mount((path) => path.endsWith('/status') ? { ...snapshot(), settings } : backend(path))
    await app.flush()
    assert.match(app.text(), expected)
    app.unmount()
  }
})

test('QR rejects non-Baidu URLs and status failures remain retryable', async () => {
  let fail = true
  const app = mount((path) => {
    if (path.endsWith('/status') && fail) return { ok: false }
    if (path.endsWith('/qr')) return { ok: true, sessionId: 'qr-session-test', imgurl: 'https://baidu.com.evil.example/qr', expiresAt: Date.now() + 60000 }
    return backend(path)
  })
  await app.flush()
  assert.match(app.text(), /状态读取失败/)
  fail = false
  await app.click('刷新状态')
  assert.match(app.text(), /测试吧/)
  await app.click('获取登录二维码')
  assert.equal(app.nodes().filter((n) => n.type === 'img').length, 0)
  app.unmount()
})
