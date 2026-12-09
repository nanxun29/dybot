/** Real ffmpeg/ffprobe probe using synthetic footage; no account or network required. */
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createProcessRunner } from '../src/media/runner.ts'
import { extractFramesAt } from '../src/media/frames.ts'

const dir = mkdtempSync(join(tmpdir(), 'dy-media-smoke-'))
try {
  const runner = createProcessRunner({ command: process.env.FFMPEG_PATH || 'ffmpeg', timeoutMs: 30_000 })
  const source = join(dir, 'sample.mp4')
  const generated = await runner.run(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=640x360:r=10:d=2', '-an', '-c:v', 'mpeg4', '-y', source])
  assert.equal(generated.code, 0, generated.stderr)
  const shot = await extractFramesAt(runner, { source, times: [0.5, 1.5], dir, maxEdge: 320 })
  assert.equal(shot.failures.length, 0, JSON.stringify(shot.failures)); assert.equal(shot.frames.length, 2)
  const probe = createProcessRunner({ command: process.env.FFPROBE_PATH || 'ffprobe' })
  const dimensions = []
  for (const frame of shot.frames) {
    assert.ok(existsSync(frame.path))
    const checked = await probe.run(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', frame.path])
    assert.equal(checked.code, 0, checked.stderr)
    const size = JSON.parse(checked.stdout).streams[0]
    assert.equal(size.width, 320); assert.equal(size.height, 180)
    dimensions.push(size)
  }
  console.log(JSON.stringify({ source: 'synthetic blue video, 2 seconds', times: shot.frames.map((f) => f.seconds), dimensions, status: 'passed' }, null, 2))
} finally { rmSync(dir, { recursive: true, force: true }) }
