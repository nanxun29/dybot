import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { toServerRoutes, type Route } from '../../src/web/routes.ts'

async function serve(fn: (url: string) => Promise<void>) {
  const routes: Route[] = [
    { path: '/api/test', method: 'GET', handler: (req) => ({ status: req.headers?.['x-dybo-token'] === 'secret' ? 200 : 401, body: req.query }) },
    { path: '/api/test', method: 'PUT', handler: (req) => ({ status: 200, body: req.body }) },
    { path: '/console', method: 'GET', handler: () => ({ status: 200, body: '<html>console</html>', contentType: 'text/html; charset=utf-8' }) },
  ]
  const mounted = toServerRoutes(routes)
  assert.equal(mounted.length, 2)
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close')
    const route = mounted.find((r) => r.path === new URL(req.url!, 'http://localhost').pathname)
    if (route) void route.handler(req, res)
    else { res.writeHead(404); res.end() }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  try { await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`) }
  finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
}

test('HTTP routes group methods, forward auth/query, parse JSON and render HTML', () => serve(async (base) => {
  assert.equal((await fetch(`${base}/api/test`)).status, 401)
  const get = await fetch(`${base}/api/test?q=hello`, { headers: { 'x-dybo-token': 'secret' } })
  assert.equal(get.status, 200); assert.deepEqual(await get.json(), { q: 'hello' })
  const put = await fetch(`${base}/api/test`, { method: 'PUT', body: JSON.stringify({ enabled: true }) })
  assert.deepEqual(await put.json(), { enabled: true })
  const html = await fetch(`${base}/console`)
  assert.match(html.headers.get('content-type')!, /text\/html/); assert.equal(await html.text(), '<html>console</html>')
}))

test('HTTP routes reject unsupported methods, malformed JSON and excessive bodies', () => serve(async (base) => {
  const method = await fetch(`${base}/api/test`, { method: 'DELETE' })
  assert.equal(method.status, 405); assert.match(method.headers.get('allow')!, /GET.*PUT/)
  assert.equal((await fetch(`${base}/api/test`, { method: 'PUT', body: '{broken' })).status, 400)
  assert.equal((await fetch(`${base}/api/test`, { method: 'PUT', body: 'x'.repeat(1024 * 1024 + 1) })).status, 413)
}))
