import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalize, publicConfig, mergeFromPanel } from '../src/core/config.js'
import { textToSpeech } from '../src/voice/tts.js'

test('BreezeBlue TTS posts the selected voice and saves the returned audio', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-breeze-'))
  const previousDataDir = process.env.AURABOT_DATA_DIR
  const previousFetch = globalThis.fetch
  process.env.AURABOT_DATA_DIR = dir
  const audio = Buffer.alloc(512, 1)
  audio.write('ID3', 0, 'ascii')
  let request
  globalThis.fetch = async (url, init) => {
    request = { url: String(url), init }
    return new Response(audio, { status: 200, headers: { 'content-type': 'audio/mpeg' } })
  }
  try {
    const result = await textToSpeech('你好呀', {
      engine: 'breezeblue',
      breezeblue: { apiKey: 'test-secret', voiceId: 'voc_test123', instructions: '自然、轻快' },
    })
    assert.equal(result.engine, 'breezeblue')
    assert.match(request.url, /api\.breeze\.blue\/v1\/text-to-speech\/voc_test123\?output_format=mp3_24000_128$/)
    assert.equal(request.init.method, 'POST')
    assert.equal(request.init.redirect, 'error')
    assert.equal(request.init.headers['xi-api-key'], 'test-secret')
    assert.deepEqual(JSON.parse(request.init.body), { text: '你好呀', language_code: 'zh', instructions: '自然、轻快' })
    assert.equal(readFileSync(result.file).subarray(0, 3).toString(), 'ID3')
    assert.equal(readdirSync(join(dir, 'voice-cache')).length, 1)
  } finally {
    globalThis.fetch = previousFetch
    if (previousDataDir === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previousDataDir
    rmSync(dir, { recursive: true, force: true })
  }
})

test('BreezeBlue API key stays masked and blank panel saves preserve it', () => {
  const cfg = normalize({ voice: { engine: 'breezeblue', breezeblue: { apiKey: 'secret-key', voiceId: 'voc_test123' } } })
  const view = publicConfig(cfg).voice.breezeblue
  assert.equal(view.apiKey, '')
  assert.equal(view.apiKeySet, true)
  const saved = mergeFromPanel(cfg, { voice: { breezeblue: { apiKey: '', voiceId: 'voc_test123' } } })
  assert.equal(saved.voice.breezeblue.apiKey, 'secret-key')
  assert.equal(saved.voice.engine, 'breezeblue')
})
