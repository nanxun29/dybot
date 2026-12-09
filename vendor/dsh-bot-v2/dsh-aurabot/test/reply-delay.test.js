import test from 'node:test'
import assert from 'node:assert/strict'
import { createReplyDelayCoordinator } from '../src/chat/reply-delay.js'

test('waits to a fixed deadline and allows concurrent arrivals to share one wait', async () => {
  const coordinator = createReplyDelayCoordinator()
  const first = coordinator.wait('private:1', 30_000)
  const second = coordinator.wait('private:1', 5_000)
  assert.equal(first, second)
  assert.equal(coordinator.pending('private:1'), true)
  coordinator.settle('private:1')
  await Promise.all([first, second])
  assert.equal(coordinator.pending('private:1'), false)
})

test('cancels a delay promptly and disposes outstanding waits', async () => {
  const coordinator = createReplyDelayCoordinator()
  const cancelled = coordinator.wait('group:2', 30_000)
  assert.equal(coordinator.cancel('group:2'), true)
  await cancelled
  const disposed = coordinator.wait('group:3', 30_000)
  coordinator.dispose()
  await disposed
  assert.equal(coordinator.pending('group:3'), false)
})
