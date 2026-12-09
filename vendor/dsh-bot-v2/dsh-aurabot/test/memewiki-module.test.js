import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import moduleDef from '../src/modules/memewiki/index.js'

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-memewiki-'))
  const routes = new Map()
  let context, toolFactory, dispose
  const api = {
    id: 'memewiki', dir: new URL('../src/modules/memewiki/', import.meta.url).pathname,
    settings: () => ({}), dataDir: (name = '') => join(root, name),
    log: { info() {}, warn() {}, error() {} },
    context(fn) { context = fn }, tool(fn) { toolFactory = fn },
    defineTool: (tool) => tool,
    route(path, fn) { routes.set(path, fn) },
    onDispose(fn) { dispose = fn },
    core: {
      hub: { lastTextOf: () => '去码头整点薯条是什么意思' },
      http: {
        query: (req) => Object.fromEntries(new URL(req.url, 'http://local').searchParams),
        body: async (req) => req.body || {},
      },
    },
  }
  const apiModule = moduleDef.setup.call(moduleDef, api)
  return { root, routes, context, toolFactory, dispose, apiModule, api }
}

test('梗百科模块：载入词库、查询工具、自动预查与面板增删闭环', async () => {
  const h = harness()
  try {
    assert.equal(h.apiModule.count(), 6668)
    assert.match(h.context({ chat: { kind: 'private', chatId: 'u1' }, sessionId: 's1' }), /去码头整点薯条/)

    const tools = h.toolFactory()
    const search = tools.find((tool) => tool.name === 'search_meme_wiki')
    assert.ok(search)
    assert.match((await search.execute({ query: '尼罗河二圣' }, { chat: { chatId: 'u1' } })).message, /尼罗河二圣/)

    const saved = await h.routes.get('/memewiki/save')({ body: { title: 'Aurabot梗百科测试词', usage: '模块测试' } })
    assert.equal(saved.ok, true)
    assert.equal(h.apiModule.find('Aurabot梗百科测试词')?.title, 'Aurabot梗百科测试词')
    const page = await h.routes.get('/memewiki/list')({ url: '/?q=Aurabot梗百科测试词' })
    assert.equal(page.total, 1)
    const deleted = await h.routes.get('/memewiki/delete')({ body: { title: 'Aurabot梗百科测试词' } })
    assert.equal(deleted.deleted, true)
    assert.equal(h.apiModule.find('Aurabot梗百科测试词'), null)
  } finally {
    h.dispose?.()
    rmSync(h.root, { recursive: true, force: true })
  }
})
