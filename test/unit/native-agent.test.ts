import test from 'node:test'
import assert from 'node:assert/strict'
import { createDshAgentRunner, type NativeScope, type NativeCreateOptions, type NativeHandle } from '../../src/agent/dsh-agent.ts'

function host() {
  const registered: Array<Parameters<NativeScope['tools']['register']>[0]> = []
  let disposed = 0; let canceled = 0; let sent: unknown; let options: NativeCreateOptions | undefined
  const events: NonNullable<NativeHandle['agent']['session']['events']> = [
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'answer' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  const scope: NativeScope = {
    tools: { restrict: (filter) => { assert.deepEqual(filter, { allow: [] }); return () => {} }, register: (tool) => { registered.push(tool); return () => {} } },
    systemPrompt: { section: (section) => { assert.equal(section.complete, true); return () => {} }, suppressRuntimeContext: () => () => {} },
  }
  const h: NativeHandle = {
    agent: { id: 'native-session', followup: (message) => { sent = message }, whenIdle: async () => {}, cancel: () => { canceled++ }, session: { events } },
    dispose: async () => { disposed++ },
  }
  return { agents: { create: async (opts: NativeCreateOptions) => { options = opts; opts.setup(scope); return h } },
    registered, events, handle: h, stats: () => ({ disposed, canceled, sent, options }) }
}
const input = () => ({ sessionKey: 'dm:1', systemPrompt: 'persona', userText: 'hello' })
const selection = { provider: 'mock', model: 'mock-model' }

test('native DSH uses owned handle, scoped tools, complete prompt and final visible text', async () => {
  const h = host(); const runner = createDshAgentRunner(h, selection)
  const result = await runner.run({ ...input(), tools: [{ name: 'read', description: 'read', inputSchema: { type: 'object' }, handler: async () => ({ value: 1, absent: undefined }) }] })
  assert.equal(result.text, 'answer'); assert.equal(result.toolsPassed, true)
  assert.deepEqual(h.stats().options?.agentOptions, selection)
  assert.deepEqual(await h.registered[0]!.execute({}), { value: 1 })
  assert.equal(h.stats().disposed, 1)
})

test('native DSH stores images as attachments rather than guessed base64 blocks', async () => {
  const h = host(); let stored = false
  const runner = createDshAgentRunner({ ...h, attachments: { saveImage: async ({ data, mediaType }) => { stored = true; assert.equal(Buffer.from(data).toString(), 'bytes'); assert.equal(mediaType, 'image/png'); return { attachmentId: 'img' } } } }, selection)
  await runner.run({ ...input(), images: [{ mediaType: 'image/png', data: Buffer.from('bytes').toString('base64') }], model: 'vision' })
  assert.ok(stored); assert.equal(h.stats().options?.agentOptions.model, 'vision')
  assert.deepEqual((h.stats().sent as { content: unknown[] }).content[1], { type: 'image', attachment: { attachmentId: 'img' } })
})

test('native DSH rejects missing model, unknown interface and absent attachments', async () => {
  const h = host()
  assert.equal(createDshAgentRunner(h).available, false)
  assert.equal(createDshAgentRunner({ agents: {} }).available, false)
  await assert.rejects(createDshAgentRunner(h, selection).run({ ...input(), images: [{ mediaType: 'image/png', data: 'AA==' }] }), /E_MULTIMODAL_UNAVAILABLE/)
  assert.equal(h.stats().options, undefined)
})

test('native DSH rejects incomplete turns and always disposes the owned handle', async () => {
  const h = host(); h.events[1]!.data.reason = { kind: 'error' }
  await assert.rejects(createDshAgentRunner(h, selection).run(input()), /E_AGENT_TURN_INCOMPLETE/)
  assert.equal(h.stats().disposed, 1)
})

test('native DSH cancellation stops the Agent and awaits disposal', async () => {
  const h = host(); const abort = new AbortController()
  h.handle.agent.whenIdle = async () => { abort.abort(Error('stop')) }
  await assert.rejects(createDshAgentRunner(h, selection).run({ ...input(), signal: abort.signal }), /stop/)
  assert.equal(h.stats().canceled, 1); assert.equal(h.stats().disposed, 1)
})
