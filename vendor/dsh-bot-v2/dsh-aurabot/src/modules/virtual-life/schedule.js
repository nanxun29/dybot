export function resolveTimeZone(timeZone) {
  try { new Intl.DateTimeFormat('en', { timeZone }).format(); return timeZone } catch { return 'Asia/Shanghai' }
}

export function localDate(now = new Date(), timeZone = 'Asia/Shanghai') {
  return new Intl.DateTimeFormat('en-CA', { timeZone: resolveTimeZone(timeZone), year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

export function parseSchedule(raw) {
  const text = String(raw || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
  const data = JSON.parse(text)
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.timeline)) throw new TypeError('模型输出必须包含 timeline 数组')
  let previousEnd = '00:00'
  const timeline = data.timeline.map((item, i) => {
    if (!item || typeof item !== 'object') throw new TypeError(`第 ${i + 1} 项格式无效`)
    const start = String(item.start || ''), end = String(item.end || '')
    const validStart = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(start)
    const validEnd = /^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/.test(end)
    if (!validStart || !validEnd || start >= end || start !== previousEnd) throw new TypeError(`第 ${i + 1} 项时间不连续或格式无效`)
    if (![item.activity, item.location, item.state].every((v) => typeof v === 'string')) throw new TypeError(`第 ${i + 1} 项缺少活动、地点或状态`)
    const availability = String(item.availability || 'normal').toLowerCase()
    if (!['blocked', 'low', 'normal', 'high'].includes(availability)) throw new TypeError(`第 ${i + 1} 项可打扰度无效`)
    previousEnd = end
    return { start, end, activity: item.activity.slice(0, 160), location: item.location.slice(0, 100), state: item.state.slice(0, 100), availability }
  })
  if (previousEnd !== '24:00' || !timeline.length) throw new TypeError('timeline 必须从 00:00 连续覆盖至 24:00')
  const windows = data.proactive_windows === undefined ? [] : data.proactive_windows
  if (!Array.isArray(windows) || windows.length > 8) throw new TypeError('主动窗口必须是最多 8 项的数组')
  const ids = new Set()
  const proactive_windows = windows.map((window, i) => {
    if (!window || typeof window !== 'object' || Array.isArray(window)) throw new TypeError(`第 ${i + 1} 个主动窗口格式无效`)
    const id = String(window.id || '').trim(), at = String(window.at || '').trim(), intent = String(window.intent || '').trim()
    const audience = String(window.audience || 'both')
    if (!/^[\w-]{1,40}$/.test(id) || ids.has(id) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at) || !intent || intent.length > 300 || !['private', 'group', 'both'].includes(audience)) throw new TypeError(`第 ${i + 1} 个主动窗口无效`)
    const sourceItem = timeline.find((item) => item.start <= at && at < item.end)
    if (!sourceItem || ['blocked', 'high'].includes(sourceItem.availability)) throw new TypeError(`第 ${i + 1} 个主动窗口与日程可打扰度冲突`)
    ids.add(id)
    return { id, at, intent, audience, source_item_id: String(window.source_item_id || '').slice(0, 40) }
  })
  const rawOutfit = data.outfit && typeof data.outfit === 'object' && !Array.isArray(data.outfit) ? data.outfit : null
  const outfit = rawOutfit ? {
    style: String(rawOutfit.style || '').slice(0, 80),
    summary: String(rawOutfit.summary || '').slice(0, 240),
    items: Array.isArray(rawOutfit.items) ? rawOutfit.items.filter((x) => typeof x === 'string').slice(0, 12).map((x) => x.slice(0, 100)) : [],
  } : null
  return { theme: String(data.theme || '').slice(0, 80), mood: String(data.mood || '').slice(0, 80), outfit, timeline, proactive_windows }
}

export function activeProactiveWindow(schedule, kind, now = new Date(), timeZone = 'Asia/Shanghai', graceMinutes = 5) {
  if (!['private', 'group'].includes(kind)) return null
  const zone = resolveTimeZone(timeZone)
  const date = localDate(now, zone)
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now)
  const minute = clock.split(':').reduce((n, part) => n * 60 + Number(part), 0)
  const grace = Math.max(1, Math.min(15, Number(graceMinutes) || 5))
  return schedule?.date === date ? (schedule.proactive_windows || []).find((window) => (window.audience === 'both' || window.audience === kind) && minute >= Number(window.at.slice(0, 2)) * 60 + Number(window.at.slice(3)) && minute < Number(window.at.slice(0, 2)) * 60 + Number(window.at.slice(3)) + grace) || null : null
}

export function currentItem(schedule, time = new Date().toTimeString().slice(0, 5)) {
  return schedule?.timeline?.find((item) => item.start <= time && time < item.end) || null
}

export function scheduleLine(schedule, timeZone, now = new Date()) {
  if (!schedule) return ''
  const item = currentItem(schedule, new Intl.DateTimeFormat('en-GB', { timeZone: resolveTimeZone(timeZone), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now))
  const outfit = schedule.outfit?.summary ? ` 今日穿搭：${schedule.outfit.summary}${schedule.outfit.style ? `（${schedule.outfit.style}）` : ''}。` : ''
  return `【虚拟人生｜${schedule.date}】主题：${schedule.theme || '日常'}；心情：${schedule.mood || '平常'}。${item ? `现在 ${item.start}-${item.end}：${item.activity}，在${item.location}，状态：${item.state}。` : '当前时段待更新。'}${outfit}`
}

export function demo() {
  const s = parseSchedule(JSON.stringify({ timeline: [
    { start: '00:00', end: '12:00', activity: '休息', location: '家', state: '放松' },
    { start: '12:00', end: '24:00', activity: '生活', location: '附近', state: '普通' },
  ] }))
  if (currentItem(s, '13:00')?.activity !== '生活') throw new Error('schedule lookup failed')
  try { parseSchedule('{"timeline":[]}'); throw new Error('invalid schedule accepted') } catch (e) { if (e.message === 'invalid schedule accepted') throw e }
}
if (import.meta.url === `file://${process.argv[1]}`) demo()
