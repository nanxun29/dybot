import test from 'node:test'
import assert from 'node:assert/strict'
import { createPersonaState, tickPersonaState, applyPersonaInteraction, snapshotPersona } from '../src/modules/self-evolution/persona-sim.js'

const HOUR = 60 * 60 * 1000

test('Persona Sim：按空闲时长推进状态并限制在 0 到 100', () => {
  const state = tickPersonaState(createPersonaState(0), 12 * HOUR)
  assert.equal(Math.round(state.socialNeed), 74)
  // 12 小时没人说话：一半在耗，一半在自己补觉吃东西，落在基线附近而不是掉到底
  assert.ok(state.energy > 70 && state.energy < 85, `energy=${state.energy}`)
  assert.ok(state.satiety > 70 && state.satiety < 85, `satiety=${state.satiety}`)
  const exhausted = tickPersonaState(state, 1000 * HOUR)
  assert.ok([exhausted.energy, exhausted.socialNeed, exhausted.satiety].every((n) => n >= 0 && n <= 100))
})

test('Persona Sim：掉到 0 之后能自己恢复，不会永久卡死（含面板式小步 tick）', () => {
  const starved = { energy: 0, socialNeed: 0, satiety: 0, lastTickAt: 0, lastInteractionAt: 0 }
  const once = tickPersonaState(starved, 12 * HOUR)
  assert.ok(once.energy > 20 && once.satiety > 20, `一步补算 ${once.energy}/${once.satiety}`)

  let step = starved
  for (let i = 1; i <= 72; i++) step = tickPersonaState(step, i * 10 * 60 * 1000)
  assert.ok(step.energy > 20 && step.satiety > 20, `小步 tick 也要恢复，实际 ${step.energy}/${step.satiety}`)

  // 正聊天时该消耗，不能靠恢复刷满
  const chatting = tickPersonaState({ ...starved, energy: 60, satiety: 60, lastInteractionAt: 0 }, HOUR)
  assert.ok(chatting.energy < 60 && chatting.satiety < 60)
})

test('Persona Sim：互动调整状态，Snapshot 生成效果、待办和短提示', () => {
  const state = applyPersonaInteraction(createPersonaState(0), 'good', HOUR)
  assert.deepEqual([state.energy, state.socialNeed, state.satiety, state.lastInteractionAt], [80.5, 30.5, 77, HOUR])

  const snapshot = snapshotPersona({ ...state, energy: 20, socialNeed: 90, satiety: 20, lastTickAt: 10 * HOUR, lastInteractionAt: 7 * HOUR }, 25, 10 * HOUR)
  assert.deepEqual(snapshot.effects.map((e) => e.id), ['low-energy', 'low-mood', 'lonely', 'hungry'])
  assert.equal(snapshot.todos.length, 3)
  assert.match(snapshot.prompt, /有点累/)
  assert.doesNotMatch(snapshot.prompt, /活力.*\d|心情.*\d|饱腹.*\d/)
})
