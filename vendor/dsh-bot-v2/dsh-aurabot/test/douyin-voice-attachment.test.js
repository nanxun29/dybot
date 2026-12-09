import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { createHub } from '../src/chat/hub.js'
import { normalize } from '../src/core/config.js'
import { createImAdapterRegistry } from '../src/core/im-adapters.js'

const accountId = 'A'
const ownerId = '10000001'
const chatId = JSON.stringify(['douyin', accountId, 'direct', ownerId])

test('Douyin voice replies send the generated MP3 as an audio file attachment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-douyin-voice-'))
  const previous = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  const audioFile = join(dir, 'voice.mp3')
  const mp3 = Buffer.alloc(512, 1)
  mp3.write('ID3', 0, 'ascii')
  writeFileSync(audioFile, mp3)
  const cfg = normalize({
    enabled: true, dryRun: false, ownerQQ: ownerId, workspaceDir: join(dir, 'ws'),
    merge: { enabled: false }, voice: { enabled: true }, stickers: { enabled: false },
    imAccounts: [{ platform: 'douyin', accountId, enabled: true, ownerId, allow: { private: [ownerId], groups: [] } }],
  })
  const registry = createImAdapterRegistry()
  const sent = []
  registry.register({ platform: 'douyin', accountId }, { send: async (_target, message) => { sent.push(message); return { status: 'confirmed', messageId: 'm1' } } })
  const fake = createFakeDsh({ brain: async () => '<voice>你好呀</voice>' })
  const hub = createHub({
    dsh: fake.ctx, getConfig: () => cfg, imAdapters: registry,
    log: { info() {}, debug() {}, warn() {}, error() {} },
    onebot: { call() { assert.fail('Douyin must not use OneBot') } },
    stickers: {}, tts: { speak: async () => ({ file: audioFile, engine: 'breezeblue' }) },
  })
  const off = fake.ctx.on('session/event', hub.onSessionEvent)
  try {
    await registry.receive({
      platform: 'douyin', accountId,
      conversation: { kind: 'direct', id: ownerId },
      sender: { id: ownerId, name: '主人' }, messageId: 'in1', timestamp: Date.now(),
      parts: [{ type: 'text', text: '用语音说你好' }], mentioned: true,
    })
    for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].parts.length, 1)
    assert.equal(sent[0].parts[0].type, 'file')
    assert.equal(sent[0].parts[0].name, 'dafeiyu-voice.mp3')
    assert.equal(Buffer.from(sent[0].parts[0].data).subarray(0, 3).toString(), 'ID3')
  } finally {
    off()
    hub.dispose()
    fake.dispose()
    if (previous === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
