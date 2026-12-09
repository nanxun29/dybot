import test from 'node:test'
import assert from 'node:assert/strict'
import phoneControl from '../src/modules/phone-control/index.js'
import { loadLib, libKeys } from '../src/core/modules.js'
import { fileURLToPath } from 'node:url'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MODULE_DIR = fileURLToPath(new URL('../src/modules/phone-control/', import.meta.url))
const dashboardSource = readFileSync(new URL('../src/modules/phone-control/dashboard/app.js', import.meta.url), 'utf8')
const proxySource = readFileSync(new URL('../src/modules/phone-control/index.js', import.meta.url), 'utf8')

function harness(options = {}) {
  const registrations = { tools: [], commands: [], routes: [] }
  const sentSegments = []
  const sentFiles = []
  const listeners = {}
  const api = {
    id: 'phone-control',
    dir: MODULE_DIR,
    settings: () => ({ enabled: true, bridgeUrl: 'https://astrbot.example', token: 'x'.repeat(48) }),
    config: () => ({ ownerQQ: '123', ...(options.config || {}) }),
    onebot: options.onebot || (async () => ({})),
    on: (name, listener) => { listeners[name] = listener },
    core: {
      http: { body: async (req) => req.body, send: (res, status, body, type) => { res.result = { status, body, type } } },
      hub: { sendSegments: async (...args) => sentSegments.push(args) },
    },
    sendFile: async (...args) => sentFiles.push(args),
    isOwner: (id) => String(id) === '123',
    tool: (builder) => registrations.tools.push(builder),
    command: (command) => registrations.commands.push(command),
    route: (path, fn) => registrations.routes.push([path, fn]),
    rule: () => {}, every: () => {},
  }
  const exports = phoneControl.setup(api)
  return { registrations, exports, sentSegments, sentFiles, listeners }
}

test('the core source library skips browser-only dashboard assets', async () => {
  await loadLib()
  assert.ok(!libKeys().some((key) => key.startsWith('modules/phone-control/dashboard/')))
})

test('the Aurabot dashboard proxy covers every route used by the original dashboard', () => {
  const block = proxySource.match(/const DASHBOARD_ROUTES = new Set\(\[([\s\S]*?)\]\)/)
  assert.ok(block)
  const supported = new Set([...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]))
  const invoked = new Set([...dashboardSource.matchAll(/["'](dashboard\/[\w/-]+)["']/g)].map((match) => match[1]))
  assert.ok(invoked.size >= 15, `found ${invoked.size} Dashboard API calls`)
  for (const path of invoked) assert.ok(supported.has(path), `proxy is missing ${path}`)
})

test('phone-control renderer preserves manifest, tool text, and bounded image content', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, options = {}) => new Response(JSON.stringify(options.method === 'POST'
    ? { result: { content: [
      { type: 'text', text: 'screen text from phone' },
      { type: 'image', data: { encoding: 'base64', data: Buffer.from([137, 80, 78, 71]).toString('base64') }, mediaType: 'image/png' },
    ] }, sent: [{ text: 'bridge event sent text' }], transport: { inbound_attachments: 'unsupported', sent_attachments: 'unsupported' } }
    : { tools: [{ name: 'phone_status', description: 'status detail', parameters: { type: 'object', properties: { detail: { type: 'boolean' } } } }] }), { status: 200 })
  try {
    const { registrations, sentSegments } = harness()
    const tools = registrations.tools.flatMap((builder) => builder({ chat: { kind: 'private', userId: '123', chatId: 'private:123' } }))
    const help = tools.find((tool) => tool.name === 'phone_control_help')
    const ctl = tools.find((tool) => tool.name === 'phone_control')
    const manifest = await help.execute({}, {})
    const helpBlocks = help.output.render({}, manifest)
    assert.match(helpBlocks.map((b) => b.text || '').join('\n'), /phone_status[\s\S]*detail/)
    const value = await ctl.execute({ tool: 'phone_status', arguments: {} }, {})
    const blocks = ctl.output.render({}, value)
    assert.ok(blocks.some((b) => b.type === 'text' && b.text.includes('screen text from phone')))
    assert.ok(blocks.some((b) => b.type === 'text' && b.text.includes('bridge event sent text')))
    assert.deepEqual(blocks.find((b) => b.type === 'image'), { type: 'image', data: Uint8Array.from([137, 80, 78, 71]), mediaType: 'image/png' })
    assert.equal(sentSegments[0][0], 'private:123')
    assert.equal(sentSegments[0][1][0].data.file, 'base64://iVBORw==')
  } finally { globalThis.fetch = originalFetch }
})

test('phone-control downloads a bounded validated file and sends it through Aurabot file policy', async () => {
  const originalFetch = globalThis.fetch
  const fileId = '0123456789abcdef0123456789abcdef.txt'
  const bytes = Buffer.from('phone-file-data')
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/tools')) return new Response(JSON.stringify({ tools: [{
      name: 'phone_files', description: 'phone file transfer', parameters: { type: 'object', properties: {} },
    }] }), { status: 200 })
    if (parsed.pathname.endsWith('/invoke')) return new Response(JSON.stringify({
      result: JSON.stringify({ file_id: fileId, sha256: createHash('sha256').update(bytes).digest('hex') }), sent: [{ type: 'file', transfer: 'unsupported' }],
      transport: { inbound_attachments: 'not_used', sent_attachments: 'unsupported' },
    }), { status: 200 })
    if (parsed.pathname.endsWith('/file-chunk')) {
      const offset = Number(parsed.searchParams.get('offset'))
      const length = Number(parsed.searchParams.get('length'))
      const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + length))
      return new Response(JSON.stringify({ file_id: fileId, name: fileId, size: bytes.length, offset, data: chunk.toString('base64') }), { status: 200 })
    }
    throw new Error(`Unexpected route ${parsed.pathname} ${options.method}`)
  }
  try {
    const { registrations, sentFiles } = harness()
    const tools = registrations.tools.flatMap((builder) => builder({ chat: { kind: 'private', userId: '123', chatId: 'private:123' } }))
    const control = tools.find((tool) => tool.name === 'phone_control')
    const result = await control.execute({ tool: 'phone_files', arguments: { action: 'download', send_to_chat: true } }, {})
    assert.equal(result.transport.sent_attachments, 'delivered')
    assert.equal(sentFiles[0][0], 'private:123')
    assert.equal(sentFiles[0][1], `base64://${bytes.toString('base64')}`)
    assert.equal(sentFiles[0][2], fileId)
  } finally { globalThis.fetch = originalFetch }
})

test('phone-control forwards the current owner file attachment into phone_files upload', async () => {
  const originalFetch = globalThis.fetch
  const root = mkdtempSync(join(tmpdir(), 'aurabot-phone-'))
  const source = join(root, 'sample.txt')
  const bytes = Buffer.from('owner supplied phone file')
  writeFileSync(source, bytes)
  const uploaded = []
  const fileId = '0123456789abcdef0123456789abcdef.txt'
  const apiBodies = []
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/tools')) return new Response(JSON.stringify({ tools: [{
      name: 'phone_files', description: 'upload attachment', parameters: { type: 'object', properties: {} },
    }] }), { status: 200 })
    if (parsed.pathname.endsWith('/file-upload')) {
      const body = JSON.parse(options.body)
      apiBodies.push(body)
      uploaded.push(Buffer.from(body.data, 'base64'))
      return new Response(JSON.stringify({ done: true, offset: bytes.length, file_id: fileId }), { status: 200 })
    }
    if (parsed.pathname.endsWith('/invoke')) {
      const body = JSON.parse(options.body)
      assert.equal(body.inbound_file_id, fileId)
      assert.equal(body.arguments.attachment_index, 0)
      return new Response(JSON.stringify({ result: { ok: true, message: 'uploaded' }, sent: [], transport: { inbound_attachments: 'used', sent_attachments: 'not_used' } }), { status: 200 })
    }
    throw new Error(`Unexpected route ${parsed.pathname}`)
  }
  try {
    const { registrations, listeners } = harness({
      config: { workspaceDir: root },
      onebot: async (action, params) => {
        assert.equal(action, 'get_file')
        assert.equal(params.file_id, 'qq-file-id')
        return { file: source }
      },
    })
    listeners.onebot({ post_type: 'message', message_type: 'private', user_id: '123', message: [
      { type: 'file', data: { file: 'qq-file-id', name: '手机 文档.txt' } },
    ] })
    const tools = registrations.tools.flatMap((builder) => builder({ chat: { kind: 'private', userId: '123', chatId: 'private:123' } }))
    const control = tools.find((tool) => tool.name === 'phone_control')
    const result = await control.execute({ tool: 'phone_files', arguments: { action: 'upload', phone_path: '/sdcard/sample.txt' } }, {})
    assert.equal(apiBodies.length, 1)
    assert.equal(apiBodies[0].sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.match(apiBodies[0].name, /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/)
    assert.ok(apiBodies[0].name.endsWith('.txt'))
    assert.deepEqual(Buffer.concat(uploaded), bytes)
    assert.equal(result.transport?.inbound_attachments, 'used', JSON.stringify(result))
  } finally {
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  }
})

test('phone-control drops a file if its verified SHA256 differs', async () => {
  const originalFetch = globalThis.fetch
  const fileId = '1123456789abcdef0123456789abcdef.bin'
  const bytes = Buffer.from('tampered')
  globalThis.fetch = async (url) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/tools')) return new Response(JSON.stringify({ tools: [{
      name: 'phone_files', description: 'phone file transfer', parameters: { type: 'object', properties: {} },
    }] }), { status: 200 })
    if (parsed.pathname.endsWith('/invoke')) return new Response(JSON.stringify({
      result: JSON.stringify({ file_id: fileId, sha256: '0'.repeat(64) }), sent: [],
      transport: { inbound_attachments: 'not_used', sent_attachments: 'not_used' },
    }), { status: 200 })
    const offset = Number(parsed.searchParams.get('offset'))
    const length = Number(parsed.searchParams.get('length'))
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + length))
    return new Response(JSON.stringify({ file_id: fileId, size: bytes.length, offset, data: chunk.toString('base64') }), { status: 200 })
  }
  try {
    const { registrations, sentFiles } = harness()
    const tools = registrations.tools.flatMap((builder) => builder({ chat: { kind: 'private', userId: '123', chatId: 'private:123' } }))
    const result = await tools.find((tool) => tool.name === 'phone_control').execute({
      tool: 'phone_files', arguments: { action: 'download', send_to_chat: true },
    }, {})
    assert.equal(sentFiles.length, 0)
    assert.equal(result.transport.sent_attachments, 'unsupported')
    assert.match(result.transport.sent_attachment_reason, /SHA256/)
  } finally { globalThis.fetch = originalFetch }
})

test('phone-control serves the original dashboard and proxies its GET/POST API paths', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    return new Response(JSON.stringify({ ok: true, overview: true }), { status: 200 })
  }
  try {
    const { registrations } = harness()
    const route = (path) => registrations.routes.find(([name]) => name === path)?.[1]
    const response = {}
    await route('/phone-control/dashboard')({}, response)
    assert.equal(response.result.type, 'text/html; charset=utf-8')
    assert.match(response.result.body, /手机监控面板/)
    const bootstrap = response.result.body.match(/<script>([\s\S]*?)<\/script>/)
    assert.ok(bootstrap)
    assert.doesNotThrow(() => new Function(bootstrap[1]))
    assert.match(response.result.body, /dashboard\/style\.css/)
    const get = await route('/phone-control/dashboard-proxy')({ method: 'GET', query: { path: 'dashboard/overview', query: '{"minutes":30}' } })
    assert.equal(get.overview, true)
    const post = await route('/phone-control/dashboard-proxy')({ method: 'POST', body: { path: 'dashboard/diary/delete', body: { id: 'entry-1' } } })
    assert.equal(post.ok, true)
    const dashboardCalls = calls.filter((call) => call.url.includes('/aurabot/dashboard/'))
    assert.equal(dashboardCalls[0].url, 'https://astrbot.example/astrbot_phone_control_mirror/aurabot/dashboard/overview?minutes=30')
    assert.equal(dashboardCalls[1].url, 'https://astrbot.example/astrbot_phone_control_mirror/aurabot/dashboard/diary/delete')
    assert.equal(JSON.parse(dashboardCalls[1].options.body).id, 'entry-1')
  } finally { globalThis.fetch = originalFetch }
})

test('phone-control has its own panel, keeps config out of Extensions, and invokes only for owner chats', async () => {
  assert.equal(phoneControl.keepPanel, true)
  assert.equal(phoneControl.settingsInPanel, true)
  assert.equal(phoneControl.tab, undefined)
  assert.ok(!phoneControl.settings.some((field) => field.key === 'enabled'))
  assert.ok(phoneControl.files.includes('modules/phone-control/dashboard/app.js'))
  assert.ok(phoneControl.files.includes('modules/phone-control/dashboard/LICENSE'))
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    const data = options.method === 'POST'
      ? { result: { message: 'device online' } }
      : { tools: [{ name: 'phone_status', description: 'status', parameters: { type: 'object', properties: {} } }] }
    return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const { registrations } = harness()
    assert.ok(registrations.tools.length)
    assert.deepEqual(registrations.tools[0]({ chat: { kind: 'private', userId: 'other' } }), [])
    const tools = registrations.tools.flatMap((builder) => builder({ chat: { kind: 'private', userId: '123' } }))
    const help = tools.find((tool) => tool.name === 'phone_control_help')
    const ctl = tools.find((tool) => tool.name === 'phone_control')
    const schema = await help.execute({}, {})
    assert.equal(schema.tools[0].name, 'phone_status')
    const result = await ctl.execute({ tool: 'phone_status', arguments: {} }, {})
    assert.equal(result.ok, true)
    const post = calls.find(({ options }) => options.method === 'POST')
    assert.equal(post.url, 'https://astrbot.example/astrbot_phone_control_mirror/aurabot/invoke')
    assert.equal(JSON.parse(post.options.body).actor, '123')
    assert.equal(post.options.redirect, 'error')
  } finally { globalThis.fetch = originalFetch }
})
