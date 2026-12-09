import test from 'node:test'
import assert from 'node:assert/strict'
import { planLaunch } from '../../src/channel/cdp/launch.ts'

test('headless：带 --headless=new，不要求 Xvfb，CDP 只绑回环', () => {
  const p = planLaunch({ mode: 'headless', profileDir: '/profile/a', cdpPort: 9222 })
  assert.equal(p.spawn, true)
  assert.equal(p.requiresXvfb, false)
  assert.ok(p.args.includes('--headless=new'))
  assert.ok(p.args.includes('--remote-debugging-port=9222'))
  assert.ok(p.args.includes('--remote-debugging-address=127.0.0.1'))
  assert.equal(p.display, undefined)
})

test('xvfb：需要有头模式 + 虚拟显示，且提示人工登录走 noVNC', () => {
  const p = planLaunch({ mode: 'xvfb', profileDir: '/profile/b', cdpPort: 9223, display: ':99' })
  assert.equal(p.requiresXvfb, true)
  assert.equal(p.display, ':99')
  assert.ok(!p.args.includes('--headless=new'))
  assert.ok(p.notes.some((n) => n.includes('noVNC')))
})

test('remote-cdp：不启动本地浏览器，只返回连接端点', () => {
  const p = planLaunch({
    mode: 'remote-cdp',
    profileDir: '',
    cdpPort: 9222,
    endpoint: 'http://browser-avatar:9222',
  })
  assert.equal(p.spawn, false)
  assert.equal(p.connectTo, 'http://browser-avatar:9222')
  assert.deepEqual(p.args, [])
  assert.ok(p.notes.some((n) => n.includes('公网')), '必须提醒不要把 CDP 暴露公网')
})

test('remote-cdp 缺少端点直接报错，不静默降级', () => {
  assert.throws(
    () => planLaunch({ mode: 'remote-cdp', profileDir: '', cdpPort: 9222 }),
    /必须提供 CDP endpoint/,
  )
})

test('两种本地模式都不把调试端口绑到 0.0.0.0', () => {
  for (const mode of ['headless', 'xvfb'] as const) {
    const p = planLaunch({ mode, profileDir: '/profile', cdpPort: 9222 })
    assert.ok(!p.args.some((a) => a.includes('--remote-debugging-address=0.0.0.0')))
  }
})
