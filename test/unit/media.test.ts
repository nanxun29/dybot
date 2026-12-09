import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractFrames, fillPattern, parseDuration, planExtraction, planProbe } from '../../src/media/frames.ts'
import { buildMultimodalContent, createVideoCache } from '../../src/media/content.ts'
import { openDb } from '../../src/store/db.ts'

test('抽帧计划：默认按 1fps，帧数可配且有上限', () => {
  const p = planExtraction({ input: '/tmp/a.mp4', outputPattern: '/tmp/f%04d.jpg', durationSeconds: 30 })
  assert.equal(p.expected, 30)
  assert.equal(p.times.length, 30)
  assert.equal(p.times[1], 1)
  assert.ok(p.args.includes('-i'))
  assert.ok(p.args.join(' ').includes('scale='))

  const capped = planExtraction({ input: '/tmp/a.mp4', outputPattern: '/tmp/f%04d.jpg', durationSeconds: 600, count: 100 })
  assert.equal(capped.expected, 40, '最多 40 帧，防止一次喂爆模型')
})

test('抽帧计划：指定时间点取单帧，并夹在时长内', () => {
  const p = planExtraction({
    input: '/tmp/a.mp4',
    outputPattern: '/tmp/one.jpg',
    durationSeconds: 20,
    atSeconds: 999,
  })
  assert.equal(p.expected, 1)
  assert.ok(p.args.includes('-ss'))
  const i = p.args.indexOf('-ss')
  assert.ok(Number(p.args[i + 1]) <= 19.95)
  assert.equal(p.times[0]! <= 19.95, true)
})

test('占位符填充与时长解析', () => {
  assert.equal(fillPattern('/tmp/f%04d.jpg', 0), '/tmp/f0001.jpg')
  assert.equal(fillPattern('/tmp/f%04d.jpg', 41), '/tmp/f0042.jpg')
  assert.equal(parseDuration('12.34\n'), 12.34)
  assert.equal(parseDuration('oops'), undefined)
  assert.deepEqual(planProbe('/tmp/a.mp4').slice(0, 2), ['-v', 'error'])
})

test('执行器注入：失败不返回帧，成功按时间对齐', async () => {
  const fail = await extractFrames(async () => ({ code: 1, stderr: 'boom' }), planExtraction({
    input: 'a', outputPattern: 'f%04d.jpg', durationSeconds: 3,
  }), 'f%04d.jpg')
  assert.equal(fail.code, 1)
  assert.equal(fail.frames.length, 0)

  const argvSeen: string[][] = []
  const okRes = await extractFrames(async (argv) => {
    argvSeen.push(argv)
    return { code: 0 }
  }, planExtraction({ input: 'a', outputPattern: 'f%04d.jpg', durationSeconds: 3 }), 'f%04d.jpg')
  assert.equal(okRes.frames.length, 3)
  assert.equal(okRes.frames[0]?.path, 'f0001.jpg')
  assert.equal(argvSeen.length, 1)
})

test('多模态内容：图片块 + 时间标注；超大帧被丢弃而不是硬塞', () => {
  const dir = mkdtempSync(join(tmpdir(), 'frames-'))
  const small = join(dir, 'f0001.jpg')
  const big = join(dir, 'f0002.jpg')
  writeFileSync(small, Buffer.alloc(1024, 1))
  writeFileSync(big, Buffer.alloc(4096, 1))

  const built = buildMultimodalContent({
    prompt: '这几帧里是什么？',
    framePaths: [small, big],
    maxFrameBytes: 2048,
  })
  assert.equal(built.blocks[0]?.type, 'text')
  assert.equal(built.used.length, 1)
  assert.equal(built.dropped.length, 1)
  assert.match(built.dropped[0]!.reason, /too_large/)
  const imageBlock = built.blocks.find((b) => b.type === 'image')
  assert.ok(imageBlock && imageBlock.type === 'image')
  assert.equal(imageBlock.source.media_type, 'image/jpeg')
  assert.ok(imageBlock.source.data.length > 0)
})

test('作品缓存：三元组命中；换模型或换媒体版本就要重算', () => {
  const db = openDb(':memory:')
  const cache = createVideoCache(db)
  cache.put({
    workId: 'w1',
    mediaVersion: 'h1',
    modelVersion: 'flash',
    summary: '一段数码测评',
    timeline: [{ seconds: 3, text: '桌面上的键盘', frameIndex: 0 }],
    createdAt: 1,
  })
  assert.ok(cache.get('w1', 'h1', 'flash'))
  assert.equal(cache.get('w1', 'h2', 'flash'), undefined)
  assert.equal(cache.get('w1', 'h1', 'other-model'), undefined)
  assert.equal(cache.invalidate('w1'), 1)
  assert.equal(cache.get('w1', 'h1', 'flash'), undefined)
})
