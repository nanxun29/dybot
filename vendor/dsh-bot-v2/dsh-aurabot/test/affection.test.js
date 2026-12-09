import test from 'node:test'
import assert from 'node:assert/strict'
import { applyDelta } from '../src/modules/affection/index.js'

test('affection updates stay within upstream model bounds', () => {
  const state = { affection: 99, libido: 49, aggression: 1, selfLibido: 25, selfAggression: 25, turns: 3 }
  const next = applyDelta(state, { affection: 5, libido: 3, aggression: -3, selfLibido: -3, selfAggression: 999 }, 1)
  assert.deepEqual([next.affection, next.libido, next.aggression, next.selfLibido, next.selfAggression], [100, 50, 0, 22, 28])
  assert.equal(next.turns, 4)
})
