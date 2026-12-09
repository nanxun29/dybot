/** Keyless integration against real built DSH services. Node >=24; --root <DSH checkout>. */
import { registerHooks, createRequire } from 'node:module'
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const modulesArg = process.argv.indexOf('--modules')
if (modulesArg >= 0) {
  const require = createRequire(pathToFileURL(join(resolve(process.argv[modulesArg + 1]), 'package.json')))
  registerHooks({ resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/') && context.parentURL === import.meta.url) return { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true }
    return next(specifier, context)
  } })
}
const rootArg = process.argv.indexOf('--root')
const root = rootArg < 0 ? undefined : resolve(process.argv[rootArg + 1])
if (root) {
  const packages = new Map()
  for (const group of ['vendor', 'packages']) {
    const base = join(root, group)
    for (const dir of readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      const first = join(base, dir.name)
      const candidates = group === 'vendor' ? [first] : readdirSync(first, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(first, d.name))
      for (const directory of candidates) {
        const manifest = join(directory, 'package.json')
        if (!existsSync(manifest)) continue
        const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
        packages.set(pkg.name, { directory, pkg })
      }
    }
  }
  const choose = (value) => typeof value === 'string' ? value : choose(value?.import ?? value?.default ?? value?.require)
  registerHooks({
    resolve(specifier, context, next) {
      const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
      const entry = packages.get(name)
      if (!entry) return next(specifier, context)
      const subpath = specifier === name ? '.' : `.${specifier.slice(name.length)}`
      const target = choose(entry.pkg.exports?.[subpath] ?? (subpath === '.' ? entry.pkg.main : undefined))
      if (!target) throw Error(`No built export for ${specifier}; build the DSH checkout first`)
      return { url: pathToFileURL(join(entry.directory, target)).href, shortCircuit: true }
    },
    load(url, context, next) {
      if (url.startsWith(pathToFileURL(root).href) && url.endsWith('.js')) {
        const source = readFileSync(fileURLToPath(url), 'utf8')
        // Some local build outputs are ESM despite stale package type metadata.
        if (/^(import|export) /m.test(source)) return { source, format: 'module', shortCircuit: true }
      }
      return next(url, context)
    },
  })
}
const [{ Context }, { default: Llm, LlmAdapter }, sessionModule, { default: Prompt }, { default: Tools }, { default: Agents }, { default: Loop }, { default: WebServer }, plugin, { createDshAgentRunner }] = await Promise.all([
  import('@deepseek-ai/cordis'), import('@deepseek-ai/dsh-llm'), import('@deepseek-ai/dsh-session'),
  import('@deepseek-ai/dsh-system-prompt'), import('@deepseek-ai/dsh-tools'), import('@deepseek-ai/dsh-agent'),
  import('@deepseek-ai/dsh-agent-loop'), import('@deepseek-ai/dsh-host-webserver'),
  import('../src/index.ts'), import('../src/agent/dsh-agent.ts'),
])
const dir = mkdtempSync(join(tmpdir(), 'dy-dsh-smoke-'))
const ctx = new Context()
let modelCalls = 0; let toolCalls = 0
class KeylessAdapter extends LlmAdapter {
  async *stream(request) {
    modelCalls++
    assert.equal(request.tools.length, 1, 'host shell/fs tools must be masked')
    assert.equal(request.tools[0].name, 'douyin_probe')
    const block = modelCalls === 1
      ? { type: 'tool-call', id: 'probe-call', name: 'douyin_probe', arguments: '{}' }
      : { type: 'text', text: 'native-tool-loop-ok' }
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: modelCalls === 1 ? 'tool-calls' : 'stop' } }
  }
}
try {
  const modern = !sessionModule.default
  const Sessions = sessionModule.default ?? (await import('@deepseek-ai/dsh-session-store')).default
  for (const service of [Llm, Sessions, Prompt, Tools, Agents]) await ctx.plugin(service)
  if (modern) {
    await ctx.plugin((await import('@deepseek-ai/dsh-session-data-persisted')).default)
    await ctx.plugin((await import('@deepseek-ai/dsh-session-projection')).default)
    await ctx.plugin(await import('@deepseek-ai/dsh-tool-registry-native'))
  }
  await ctx.plugin(Loop, { agents: [] })
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  ctx.llm.registerAdapter(['dybot-probe'], new KeylessAdapter())
  ctx.tools.register({ name: 'host_shell', description: 'must not be exposed', parameters: { type: 'object' }, output: { schema: {}, render: () => [] }, execute: async () => { throw Error('host tool leaked') } })
  const runner = createDshAgentRunner(ctx, { provider: 'dybot-probe', model: 'keyless' })
  const result = await runner.run({ sessionKey: 'probe:dm:1', systemPrompt: 'Only use the supplied social tool.', userText: 'probe', tools: [{ name: 'douyin_probe', description: 'Read-only probe', inputSchema: { type: 'object', properties: {} }, handler: async () => { toolCalls++; return { ok: true } } }] })
  assert.equal(result.text, 'native-tool-loop-ok'); assert.equal(toolCalls, 1); assert.equal(result.toolsPassed, true)
  // Load the actual plugin on the real Cordis service graph; no CDP endpoints, observe only.
  const previousHome = process.env.DSH_HOME; process.env.DSH_HOME = dir
  const previousMode = process.env.DYBO_MODE; process.env.DYBO_MODE = 'production'
  let fiber
  try { fiber = await ctx.plugin(plugin) }
  finally {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome
    if (previousMode === undefined) delete process.env.DYBO_MODE; else process.env.DYBO_MODE = previousMode
  }
  const base = `http://127.0.0.1:${ctx.webServer.port}`
  const consoleResponse = await fetch(`${base}/console`)
  assert.equal(consoleResponse.status, 200); assert.match(await consoleResponse.text(), /html/)
  const capabilitiesNoAuth = await fetch(`${base}/api/douyin/capabilities`)
  assert.ok([401, 503].includes(capabilitiesNoAuth.status), `expected unauthenticated deny, got ${capabilitiesNoAuth.status}`)
  await capabilitiesNoAuth.text()
  const capabilities = await fetch(`${base}/api/douyin/capabilities`, {
    headers: { 'x-dybo-token': process.env.DYBO_ADMIN_TOKEN || 'smoke-probe-token' },
  })
  assert.equal(capabilities.status, 200); await capabilities.text()
  await fiber.dispose()
  const removed = await fetch(`${base}/api/douyin/capabilities`)
  assert.equal(removed.status, 404); await removed.text()
  console.log(JSON.stringify({ host: 'real DSH services', model: 'keyless scripted adapter', modelCalls, toolCalls, pluginLoad: 'passed', http: 'passed', unload: 'passed', douyin: 'not tested' }, null, 2))
} finally {
  await ctx.fiber.dispose()
  rmSync(dir, { recursive: true, force: true })
}
