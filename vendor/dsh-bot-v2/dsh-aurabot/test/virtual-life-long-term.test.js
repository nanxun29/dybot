import test from 'node:test'
import assert from 'node:assert/strict'
import { expandStageDay, validateStageBundle } from '../src/modules/virtual-life/long-term.js'

const stage = (overrides = {}) => ({
  id: 'semester-fall', name: '秋季学期', kind: 'academic', start_date: '2026-09-01', end_date: '2026-09-30', priority: 50,
  constraints: ['按时上课'], weekly_rules: [{ title: '课程', start: '09:00', end: '10:30', weekdays: [2], required: true }],
  special_dates: [{ title: '考试', start: '09:30', end: '10:00', date: '2026-09-08', required: true }],
  special_periods: [{ name: '备考周', start_date: '2026-09-07', end_date: '2026-09-12', constraints: ['减少娱乐'] }],
  milestones: [{ date: '2026-09-10', title: '期中考试', lead_days: 3 }], ...overrides,
})

test('validates stage bundle and expands prioritized daily obligations', () => {
  const stages = validateStageBundle({ stages: [stage()] }, 'persona-a')
  const expanded = expandStageDay(stages, 'persona-a', '2026-09-08')
  assert.equal(expanded.stage.id, 'semester-fall')
  assert.equal(expanded.fixed_events[0].title, '考试')
  assert.deepEqual(expanded.constraints, ['按时上课', '减少娱乐'])
  assert.equal(expanded.milestones[0].title, '期中考试')
  assert.equal(expandStageDay(stages, 'persona-b', '2026-09-08'), null)
})

test('rejects invalid stage dates, duplicate ids, non-contiguous bundles, and event conflicts', () => {
  assert.throws(() => validateStageBundle({ stages: [stage({ start_date: '2026-02-30' })] }, 'p'))
  assert.throws(() => validateStageBundle({ stages: [stage(), stage()] }, 'p'), /唯一/)
  assert.throws(() => validateStageBundle({ stages: [stage(), stage({ id: 'winter', start_date: '2026-10-02', end_date: '2026-10-31', special_dates: [], special_periods: [], milestones: [] })] }, 'p'), /连续/)
  const conflict = validateStageBundle({ stages: [stage({ weekly_rules: [
    { title: '长课', start: '08:00', end: '12:00', weekdays: [2] },
    { title: '嵌套会议', start: '09:00', end: '10:00', weekdays: [2] },
  ], special_dates: [] })] }, 'p')
  assert.throws(() => expandStageDay(conflict, 'p', '2026-09-08'), /冲突/)
})
