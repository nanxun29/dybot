import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import virtualLife from '../src/modules/virtual-life/index.js'
import { activeProactiveWindow, currentItem, localDate, parseSchedule, scheduleLine } from '../src/modules/virtual-life/schedule.js'

function setupModule(dir, { personaId = 'persona-a', persona = '人格 A', enabled = true, autoRenewLongTerm = false, renewalLeadDays = 14, replyDelayEnabled = false, maxReplyDelaySeconds = 300, ask } = {}) {
  const contexts = [], tools = [], routes = [], commands = [], events = []
  const api = {
    dataDir: (...parts) => join(dir, ...parts),
    settings: () => ({ enabled, timeZone: 'Asia/Tokyo', autoRenewLongTerm, renewalLeadDays, replyDelayEnabled, maxReplyDelaySeconds }),
    config: () => ({ persona: { current: personaId } }),
    core: { personas: { current: () => persona }, http: { body: async () => ({}) } },
    ask: ask || (async () => JSON.stringify({ theme: '日常', mood: '平静', timeline: [
      { start: '00:00', end: '24:00', activity: '生活', location: '家', state: '普通' },
    ] })),
    log: { error() {}, info() {} }, isOwner: () => true,
    context(fn) { contexts.push(fn) }, every() {}, later() {}, on(name, fn) { events.push({ name, fn }) }, onDispose() {}, command(spec) { commands.push(spec) },
    route(path, fn) { routes.push({ path, fn }) }, tool(fn) { tools.push(fn) },
    defineTool: (spec) => spec,
  }
  return { mod: virtualLife.setup(api), contexts, tools, routes, commands, events }
}

test('parses a full-day timeline and finds the current item', () => {
  const plan = parseSchedule(JSON.stringify({ theme: '宅家', mood: '放松', outfit: { style: '舒适休闲', summary: '白衬衫搭配牛仔裤', items: ['白衬衫', '牛仔裤'] }, timeline: [
    { start: '00:00', end: '08:00', activity: '睡觉', location: '家', state: '休息' },
    { start: '08:00', end: '24:00', activity: '生活', location: '家', state: '普通' },
  ] }))
  assert.equal(currentItem(plan, '09:30').activity, '生活')
  assert.match(scheduleLine({ ...plan, date: '2026-10-30' }, 'Asia/Tokyo', new Date('2026-10-30T03:00:00Z')), /宅家/)
  assert.match(scheduleLine({ ...plan, date: '2026-10-30' }, 'Asia/Tokyo', new Date('2026-10-30T03:00:00Z')), /白衬衫搭配牛仔裤/)
  assert.deepEqual(plan.outfit.items, ['白衬衫', '牛仔裤'])
})

test('validates proactive windows and matches only their audience inside the delivery grace', () => {
  const plan = { ...parseSchedule(JSON.stringify({ timeline: [{ start: '00:00', end: '24:00', activity: '工作', location: '家', state: '忙碌' }], proactive_windows: [{ id: 'lunch', at: '12:00', intent: '问候', audience: 'private', source_item_id: 'work' }] })), date: '2026-10-30' }
  assert.equal(plan.proactive_windows.length, 1)
  assert.equal(activeProactiveWindow(plan, 'private', new Date('2026-10-30T12:03:00Z'), 'UTC').id, 'lunch')
  assert.equal(activeProactiveWindow(plan, 'group', new Date('2026-10-30T12:03:00Z'), 'UTC'), null)
  assert.equal(activeProactiveWindow(plan, 'private', new Date('2026-10-30T12:06:00Z'), 'UTC'), null)
  assert.throws(() => parseSchedule(JSON.stringify({ timeline: [{ start: '00:00', end: '24:00', activity: 'x', location: 'y', state: 'z' }], proactive_windows: [{ id: 'bad', at: '24:00', intent: 'x', audience: 'both' }] })), /主动窗口/)
  assert.throws(() => parseSchedule(JSON.stringify({ timeline: [{ start: '00:00', end: '24:00', activity: 'x', location: 'y', state: 'z', availability: 'blocked' }], proactive_windows: [{ id: 'bad', at: '12:00', intent: 'x', audience: 'both' }] })), /可打扰度冲突/)
})

test('rejects gaps, invalid clocks and incomplete days', () => {
  for (const timeline of [
    [{ start: '00:00', end: '23:00', activity: 'x', location: 'y', state: 'z' }],
    [{ start: '00:00', end: '08:00', activity: 'x', location: 'y', state: 'z' }, { start: '09:00', end: '24:00', activity: 'x', location: 'y', state: 'z' }],
    [{ start: '99:00', end: '24:00', activity: 'x', location: 'y', state: 'z' }],
  ]) assert.throws(() => parseSchedule(JSON.stringify({ timeline })))
})

test('formats local calendar date and falls back from an invalid timezone', () => {
  assert.equal(localDate(new Date('2026-10-30T15:00:00Z'), 'Asia/Tokyo'), '2026-10-31')
  assert.equal(localDate(new Date('2026-10-30T00:00:00Z'), 'Bad/Zone'), '2026-10-30')
})

test('module persists generated schedules and exposes schedule lookup tool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-'))
  const tools = []
  const api = {
    dataDir: (...parts) => join(dir, ...parts),
    settings: () => ({ enabled: true, timeZone: 'Asia/Tokyo' }),
    config: () => ({ persona: { current: 'test-persona' } }),
    core: { personas: { current: () => '测试人格' }, http: { body: async () => ({}) } },
    ask: async () => JSON.stringify({ theme: '休闲', mood: '平静', outfit: { style: '日常', summary: '浅色针织衫', items: ['针织衫'] }, timeline: [
      { start: '00:00', end: '24:00', activity: '休息', location: '家', state: '放松' },
    ] }),
    log: { error() {} }, isOwner: () => true,
    context() {}, every() {}, later() {}, on() {}, onDispose() {}, command() {}, route() {}, tool(fn) { tools.push(fn) },
    defineTool: (spec) => spec,
  }
  try {
    const mod = virtualLife.setup(api)
    const result = await mod.generate('2026-10-30')
    assert.equal(result.ok, true)
    assert.equal(mod.scheduleFor('2026-10-30').theme, '休闲')
    const tool = tools[0]({ chat: { kind: 'private' } })
    const lookup = await tool.execute({ date: '2026-10-30' })
    assert.match(lookup.message, /休闲/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('isolates schedules and future requirements by stable persona id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-scope-'))
  const today = localDate(new Date(), 'Asia/Tokyo')
  const future = new Date(`${today}T12:00:00Z`)
  future.setUTCDate(future.getUTCDate() + 1)
  const futureDate = future.toISOString().slice(0, 10)
  const prompts = []
  try {
    const a = setupModule(dir, { personaId: 'persona-a', persona: 'A', ask: async ({ text }) => { prompts.push(text); return JSON.stringify({ timeline: [{ start: '00:00', end: '24:00', activity: 'A日程', location: '家', state: '普通' }] }) } })
    await a.mod.generate(today)
    await a.commands.find((x) => x.name === '虚拟人生').run(`要求 ${futureDate} 只属于A`, { userId: 'owner' })

    const b = setupModule(dir, { personaId: 'persona-b', persona: 'B', ask: async ({ text }) => { prompts.push(text); return JSON.stringify({ timeline: [{ start: '00:00', end: '24:00', activity: 'B日程', location: '家', state: '普通' }] }) } })
    assert.equal(b.mod.scheduleFor(today), null)
    await b.mod.generate(futureDate)
    assert.doesNotMatch(prompts.at(-1), /只属于A/)
    await b.commands.find((x) => x.name === '虚拟人生').run(`要求 ${futureDate} 只属于B`, { userId: 'owner' })
    await b.mod.generate(futureDate)
    assert.match(prompts.at(-1), /只属于B/)

    const switchedBack = setupModule(dir, { personaId: 'persona-a' })
    assert.equal(switchedBack.mod.scheduleFor(today).timeline[0].activity, 'A日程')
    assert.equal(switchedBack.mod.state.requirementsByPersona['persona-a'][futureDate], '只属于A')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('migrates legacy date-only state to the known persona and includes same-persona history in generation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-migration-'))
  const today = localDate(new Date(), 'Asia/Tokyo')
  const promptParts = []
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ byDate: {
    '2020-01-01': { date: '2020-01-01', theme: '旧生活', mood: '平静', timeline: [{ start: '00:00', end: '24:00', activity: '旧日程连续性标记', location: '家', state: '普通' }] },
  }, requirements: {} }))
  try {
    const { mod } = setupModule(dir, { personaId: 'known-persona', ask: async ({ text }) => { promptParts.push(text); return JSON.stringify({ timeline: [{ start: '00:00', end: '24:00', activity: '生活', location: '家', state: '普通' }] }) } })
    assert.equal(mod.scheduleFor('2020-01-01').theme, '旧生活')
    assert.equal(mod.state.byPersona['known-persona']['2020-01-01'].theme, '旧生活')
    await mod.generate(today)
    assert.match(promptParts[0], /近期历史日程/)
    assert.match(promptParts[0], /旧日程连续性标记/)
    assert.match(promptParts[0], /已批准长期安排/)
    assert.match(promptParts[0], /已批准长期安排："无"/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('keeps legacy schedules isolated when no stable persona id exists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-legacy-'))
  const today = localDate(new Date(), 'Asia/Tokyo')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ byDate: { [today]: { date: today, theme: '旧日程', timeline: [] } }, requirements: {} }))
  try {
    const { mod, commands } = setupModule(dir, { personaId: '' })
    assert.equal(mod.scheduleFor(today), null)
    assert.equal(mod.state.legacyByDate[today].theme, '旧日程')
    assert.match(await commands.find((x) => x.name === '虚拟人生').run(`查看旧 ${today}`, { userId: 'owner' }), /旧日程/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('requires approval for long-term stages and injects approved constraints into schedule generation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-stage-'))
  const prompts = []
  try {
    const { contexts, commands, tools, mod } = setupModule(dir, { ask: async ({ text }) => { prompts.push(text); return JSON.stringify({ timeline: [{ start: '00:00', end: '24:00', activity: '安排', location: '家', state: '普通' }] }) } })
    const command = commands.find((x) => x.name === '大时间表')
    const today = localDate(new Date(), 'Asia/Tokyo')
    const tomorrow = new Date(`${today}T12:00:00Z`); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
    const milestoneDate = tomorrow.toISOString().slice(0, 10)
    const data = { stages: [{ id: 'exam', name: '考试周', kind: 'academic', summary: '复习与考试', start_date: today, end_date: milestoneDate, priority: 80, constraints: ['优先复习'], weekly_rules: [{ title: '复习', start: '09:00', end: '10:00', weekdays: [4] }], special_dates: [], special_periods: [], milestones: [{ date: milestoneDate, title: '期中考', lead_days: 3 }] }] }
    assert.match(await command.run(`导入 ${JSON.stringify(data)}`, { userId: 'owner' }), /草稿/)
    assert.doesNotMatch(contexts[0]({ chat: { kind: 'private' } }), /考试周/)
    assert.match(await command.run('批准', { userId: 'owner' }), /已批准/)
    assert.match(contexts[0]({ chat: { kind: 'private' } }), /优先复习/)
    const longTermTool = tools[1]({ chat: { kind: 'private' } })
    assert.match((await longTermTool.execute({ date: today })).message, /考试周/)
    await mod.generate(today)
    assert.match(prompts[0], /期中考/)
    assert.match(prompts[0], /复习/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('auto-renews a contiguous long-term timeline only when enabled and throttles repeated attempts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-renew-'))
  const disabledDir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-renew-off-'))
  let asks = 0
  const future = { stages: [{ id: 'renewed', name: '新阶段', kind: 'project', start_date: '2026-10-31', end_date: '2026-11-30', priority: 20, constraints: [], weekly_rules: [], special_dates: [], special_periods: [], milestones: [] }] }
  try {
    const { mod } = setupModule(dir, { autoRenewLongTerm: true, ask: async () => { asks++; return JSON.stringify(future) } })
    mod.state.longTerm.stages.push({ id: 'old', persona_id: 'persona-a', name: '旧阶段', kind: 'custom', start_date: '2026-10-01', end_date: '2026-10-30', priority: 10, constraints: [], weekly_rules: [], special_dates: [], special_periods: [], milestones: [] })
    await mod.renewLongTerm('2026-10-20')
    assert.equal(asks, 1)
    assert.equal(mod.state.longTerm.stages.length, 2)
    await mod.renewLongTerm('2026-10-21')
    assert.equal(asks, 1)

    const disabled = setupModule(disabledDir, { autoRenewLongTerm: false, ask: async () => { asks++; return JSON.stringify(future) } })
    await disabled.mod.renewLongTerm('2026-10-20')
    assert.equal(asks, 1)

    const failDir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-renew-fail-'))
    try {
      let failures = 0
      const failing = setupModule(failDir, { autoRenewLongTerm: true, ask: async () => { failures++; throw new Error('model offline') } })
      failing.mod.state.longTerm.stages.push({ id: 'old', persona_id: 'persona-a', name: '旧阶段', kind: 'custom', start_date: '2026-10-01', end_date: '2026-10-30', priority: 10, constraints: [], weekly_rules: [], special_dates: [], special_periods: [], milestones: [] })
      await assert.rejects(failing.mod.renewLongTerm('2026-10-20'), /model offline/)
      await failing.mod.renewLongTerm('2026-10-21')
      assert.equal(failures, 1)
    } finally { rmSync(failDir, { recursive: true, force: true }) }
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(disabledDir, { recursive: true, force: true }) }
})

test('exposes only the current persona daily proactive window and its audience budget', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-windows-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ byPersona: { 'persona-a': { '2026-10-30': { date: '2026-10-30', timeline: [{ start: '00:00', end: '24:00', activity: '工作', location: '家', state: '普通' }], proactive_windows: [{ id: 'private-lunch', at: '12:00', intent: '问候', audience: 'private' }, { id: 'group-lunch', at: '12:00', intent: '群聊闲谈', audience: 'group' }] } } } }))
  try {
    const { mod } = setupModule(dir)
    const now = new Date('2026-10-30T03:03:00Z')
    assert.deepEqual(mod.proactiveWindow('private', now), { id: 'private-lunch', at: '12:00', intent: '问候', audience: 'private', date: '2026-10-30', budget: 1 })
    assert.equal(mod.proactiveWindow('private', new Date('2026-10-30T03:06:00Z')), null)
    assert.equal(setupModule(dir, { personaId: 'persona-b' }).mod.proactiveWindow('private', now), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('gates availability-aware reply delays behind the module setting and caps them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-delay-'))
  const today = localDate(new Date(), 'Asia/Tokyo')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ byPersona: { 'persona-a': { [today]: { date: today, theme: 'work', mood: 'focused', timeline: [{ start: '00:00', end: '24:00', activity: 'work', location: 'office', state: 'busy', availability: 'low' }] } } } }))
  try {
    const enabled = setupModule(dir, { replyDelayEnabled: true, maxReplyDelaySeconds: 20 })
    const policy = enabled.events.find((x) => x.name === 'reply/delay').fn
    assert.equal(policy(0, { chatId: 'private:1' }), 20_000)
    const disabled = setupModule(dir, { replyDelayEnabled: false })
    assert.equal(disabled.events.find((x) => x.name === 'reply/delay').fn(0, { chatId: 'private:1' }), undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('disables context and query tools but keeps read-only historical command access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-virtual-life-disabled-'))
  const today = localDate(new Date(), 'Asia/Tokyo')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ byPersona: { 'persona-a': { [today]: { date: today, theme: '保留日程', mood: '平静', timeline: [{ start: '00:00', end: '24:00', activity: '旧日程查看', location: '家', state: '普通' }] } } }, requirementsByPersona: {} }))
  try {
    const { contexts, tools, commands } = setupModule(dir, { enabled: false })
    assert.equal(contexts[0]({ chat: { kind: 'private' } }), '')
    assert.deepEqual(tools[0]({ chat: { kind: 'private' } }), [])
    assert.match(await commands.find((x) => x.name === '虚拟人生').run('查看', { userId: 'owner' }), /旧日程查看/)
    assert.deepEqual(await tools[0]({ chat: { kind: 'private' } }), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
