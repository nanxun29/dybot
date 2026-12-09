const KINDS = new Set(['academic', 'project', 'custom'])
const dateOk = (value) => {
  const text = String(value || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false
  const parsed = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text
}
const dateValue = (value) => Date.parse(`${value}T00:00:00Z`)
const strings = (items, max = 200) => Array.isArray(items) ? items.filter((x) => typeof x === 'string').map((x) => x.trim().slice(0, max)).filter(Boolean).slice(0, 50) : []
const minute = (value) => {
  const match = /^(?:([01]\d|2[0-3]):([0-5]\d))$/.exec(String(value || ''))
  if (!match) throw new TypeError('固定事件时间必须使用 HH:MM')
  return Number(match[1]) * 60 + Number(match[2])
}

function validateEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('固定事件格式无效')
  const start = String(raw.start || ''), end = String(raw.end || '')
  if (minute(start) >= minute(end)) throw new TypeError('固定事件开始时间必须早于结束时间')
  const title = String(raw.title || '').trim().slice(0, 120)
  if (!title) throw new TypeError('固定事件必须包含 title')
  return { title, start, end, location: String(raw.location || '').trim().slice(0, 120), participants: strings(raw.participants, 80), required: raw.required !== false }
}

export function validateStage(raw, personaId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('阶段格式无效')
  const id = String(raw.id || '').trim().slice(0, 80), name = String(raw.name || '').trim().slice(0, 120)
  if (!id || !name) throw new TypeError('阶段必须包含 id 和 name')
  const start = String(raw.start_date || ''), end = String(raw.end_date || '')
  if (!dateOk(start) || !dateOk(end) || start > end) throw new TypeError('阶段日期范围无效')
  const kind = String(raw.kind || 'custom')
  if (!KINDS.has(kind)) throw new TypeError('kind 必须是 academic、project 或 custom')
  const priority = raw.priority ?? 0
  if (!Number.isInteger(priority) || priority < 0 || priority > 100) throw new TypeError('priority 必须为 0 到 100 的整数')
  const inRange = (date) => dateOk(date) && date >= start && date <= end
  const weeklyRules = (Array.isArray(raw.weekly_rules) ? raw.weekly_rules : []).slice(0, 100).map((item) => {
    const event = validateEvent(item)
    const weekdays = [...new Set((Array.isArray(item.weekdays) ? item.weekdays : []).map(Number))].sort()
    if (!weekdays.length || weekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) throw new TypeError('weekly_rules.weekdays 必须为 1 到 7')
    return { ...event, weekdays }
  })
  const specialDates = (Array.isArray(raw.special_dates) ? raw.special_dates : []).slice(0, 300).map((item) => {
    const event = validateEvent(item)
    if (!inRange(String(item.date || ''))) throw new TypeError('特殊日期必须位于阶段范围内')
    return { ...event, date: item.date }
  })
  const specialPeriods = (Array.isArray(raw.special_periods) ? raw.special_periods : []).slice(0, 100).map((item) => {
    const from = String(item.start_date || ''), to = String(item.end_date || '')
    if (!inRange(from) || !inRange(to) || from > to) throw new TypeError('特殊时期必须位于阶段范围内')
    return { name: String(item.name || '特殊时期').trim().slice(0, 120), start_date: from, end_date: to, constraints: strings(item.constraints) }
  })
  const milestones = (Array.isArray(raw.milestones) ? raw.milestones : []).slice(0, 200).map((item) => {
    const date = String(item.date || ''), title = String(item.title || '').trim().slice(0, 120)
    if (!inRange(date) || !title) throw new TypeError('里程碑日期或标题无效')
    return { date, title, lead_days: Math.max(0, Math.min(365, Number.isInteger(item.lead_days) ? item.lead_days : 0)) }
  })
  return { id, persona_id: personaId, name, kind, summary: String(raw.summary || '').trim().slice(0, 1000), start_date: start, end_date: end, priority, constraints: strings(raw.constraints), weekly_rules: weeklyRules, special_dates: specialDates, special_periods: specialPeriods, milestones }
}

export function validateStageBundle(value, personaId, requiredStart) {
  if (!value || !Array.isArray(value.stages) || !value.stages.length) throw new TypeError('大时间表必须包含非空 stages 数组')
  const stages = value.stages.map((stage) => validateStage(stage, personaId)).sort((a, b) => a.start_date.localeCompare(b.start_date) || a.end_date.localeCompare(b.end_date) || a.id.localeCompare(b.id))
  if (new Set(stages.map((stage) => stage.id)).size !== stages.length) throw new TypeError('阶段 ID 必须唯一')
  if (requiredStart && stages[0].start_date !== requiredStart) throw new TypeError(`首个阶段必须从 ${requiredStart} 开始`)
  for (let i = 1; i < stages.length; i++) {
    const expected = new Date(`${stages[i - 1].end_date}T00:00:00Z`)
    expected.setUTCDate(expected.getUTCDate() + 1)
    if (expected.toISOString().slice(0, 10) !== stages[i].start_date) throw new TypeError('同一批阶段必须连续，不能重叠或留空')
  }
  return stages
}

const overlaps = (a, b) => minute(a.start) < minute(b.end) && minute(b.start) < minute(a.end)
export function expandStageDay(stages, personaId, date) {
  const matches = stages.filter((s) => s.persona_id === personaId && s.start_date <= date && date <= s.end_date)
  if (!matches.length) return null
  const stage = [...matches].sort((a, b) => b.priority - a.priority || (dateValue(a.end_date) - dateValue(a.start_date)) - (dateValue(b.end_date) - dateValue(b.start_date)))[0]
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() || 7
  const special = stage.special_dates.filter((e) => e.date === date && e.required)
  const weekly = stage.weekly_rules.filter((e) => e.weekdays.includes(weekday) && e.required && !special.some((x) => overlaps(e, x)))
  const fixedEvents = [...weekly, ...special].sort((a, b) => a.start.localeCompare(b.start))
  for (let i = 0; i < fixedEvents.length; i++) for (let j = i + 1; j < fixedEvents.length; j++) if (overlaps(fixedEvents[i], fixedEvents[j])) throw new TypeError(`固定事件冲突：${fixedEvents[j].title}`)
  const activePeriods = stage.special_periods.filter((x) => x.start_date <= date && date <= x.end_date)
  const constraints = [...new Set([...stage.constraints, ...activePeriods.flatMap((x) => x.constraints)])]
  const milestones = stage.milestones.filter((x) => dateValue(x.date) - x.lead_days * 86400000 <= dateValue(date) && date <= x.date)
  return { stage, fixed_events: fixedEvents, active_periods: activePeriods, constraints, milestones }
}
