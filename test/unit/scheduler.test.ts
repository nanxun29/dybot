import test from 'node:test'
import assert from 'node:assert/strict'
import { Scheduler } from '../../src/runtime/scheduler.ts'

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

test('同一 Session 严格串行：不能并发回同一个人', async () => {
  const s = new Scheduler({ maxConcurrent: 4 })
  const log: string[] = []
  let active = 0
  let maxActive = 0

  const tasks = [1, 2, 3].map((i) =>
    s.run('session-a', async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      log.push(`start-${i}`)
      await delay(10)
      log.push(`end-${i}`)
      active -= 1
    }),
  )
  await Promise.all(tasks)

  assert.equal(maxActive, 1)
  assert.deepEqual(log, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3'])
})

test('不同 Session 受全局并发限制', async () => {
  const s = new Scheduler({ maxConcurrent: 2 })
  let active = 0
  let maxActive = 0

  await Promise.all(
    ['a', 'b', 'c', 'd'].map((k) =>
      s.run(k, async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await delay(10)
        active -= 1
      }),
    ),
  )

  assert.equal(maxActive, 2)
  assert.equal(s.stats.running, 0)
})

test('单个任务抛错不影响同 Session 的后续任务', async () => {
  const s = new Scheduler({ maxConcurrent: 1 })
  await assert.rejects(() => s.run('k', async () => { throw new Error('boom') }))
  const ok = await s.run('k', async () => 'next-ok')
  assert.equal(ok, 'next-ok')
})
