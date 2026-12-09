// 生理需求：饿、渴、累、困。纯函数放这里，读写和调度在 modules/needs。
//
// 设计上的两条边界（照抄社区里最有效的那一版）：
//   1. 时间会过去：离线按时间差补算，最多补 96 小时，不因为机器人关了就不饿；
//   2. 到阈值会自己处理（吃饭、喝水、休息、睡觉），但不发消息——"去吃饭"不是一个通知，是一个状态变化。
// 另外，睡着时被叫到只迷糊应一句，不继续聊。

export const NEED_KEYS = ['hunger', 'thirst', 'fatigue', 'sleepiness']
export const DAY_MS = 86_400_000
const HOUR = 3_600_000
const SETTLE_CAP_HOURS = 96

const clamp = (value, min = 0, max = 100) => Math.max(min, Math.min(max, Number(value) || 0))
const round = (value) => Math.round(Number(value) || 0)

/** 聊到这些词才把身体状态塞进上下文；平时不占提示词。 */
export const NEED_WORDS = /(吃|饭|饿|喝|水|渴|咖啡|睡|困|累|休息|熬夜|起床|白米饭|零食|宵夜|做饭|床|沙发|电饭锅|午觉)/

export const ACTIONS = {
  eat: { label: '吃饭', hunger: -35, thirst: -5, fatigue: -5, sleepiness: -2, minutes: 30 },
  drink: { label: '喝水', hunger: 0, thirst: -40, fatigue: 0, sleepiness: 0, minutes: 10 },
  coffee: { label: '喝咖啡', hunger: 0, thirst: -10, fatigue: -10, sleepiness: -25, caffeine: 40, minutes: 180 },
  rest: { label: '休息', hunger: 0, thirst: 0, fatigue: -30, sleepiness: -10, minutes: 30 },
  read: { label: '看书', hunger: 2, thirst: 2, fatigue: 8, sleepiness: 4, minutes: 20 },
  out: { label: '出门', hunger: 6, thirst: 8, fatigue: 12, sleepiness: 2, minutes: 60 },
}

export function defaultState(now = Date.now()) {
  return {
    at: now,
    hunger: 20,
    thirst: 25,
    fatigue: 15,
    sleepiness: 30,
    caffeine: 0,
    asleep: false,
    sleepUntil: 0,
    lastAction: {},
    history: [],
  }
}

const hourOf = (ms) => new Date(ms).getHours()

/** 这个时刻在不在睡觉时段里（支持跨零点，比如 23 → 8）。 */
export function inSleepWindow(ms, { sleepFrom = 1, sleepTo = 9 } = {}) {
  const from = Number(sleepFrom)
  const to = Number(sleepTo)
  const h = hourOf(ms)
  if (from === to) return false
  return from < to ? h >= from && h < to : h >= from || h < to
}

/** 这个时刻之后，下一个 sleepTo 点的毫秒时间戳。 */
export function nextWakeAt(ms, { sleepTo = 9 } = {}) {
  const to = Number(sleepTo)
  const d = new Date(ms)
  d.setMinutes(0, 0, 0)
  d.setHours(to)
  if (d.getTime() <= ms) d.setDate(d.getDate() + 1)
  return d.getTime()
}

function rates(ms, cfg) {
  const night = hourOf(ms) >= 22 || hourOf(ms) < 6
  return {
    hunger: Number(cfg.hungerRate ?? 4),
    thirst: Number(cfg.thirstRate ?? 5),
    fatigue: Number(cfg.fatigueRate ?? 2.5),
    sleepiness: Number(cfg.sleepinessRate ?? 3) * (night ? 1.6 : 1),
  }
}

function applyStep(state, ms, hours, cfg) {
  const s = { ...state }
  const r = rates(ms, cfg)
  if (s.asleep) {
    // 睡着：困意和疲劳都往下走，饿渴照常涨（慢慢）
    s.sleepiness = clamp(s.sleepiness - 12 * hours)
    s.fatigue = clamp(s.fatigue - 8 * hours)
    s.hunger = clamp(s.hunger + r.hunger * 0.4 * hours)
    s.thirst = clamp(s.thirst + r.thirst * 0.4 * hours)
    s.caffeine = clamp(s.caffeine - 5 * hours)
    if (s.sleepUntil && ms >= s.sleepUntil) {
      s.asleep = false
      s.sleepUntil = 0
      s.sleepiness = clamp(12)
      s.fatigue = clamp(s.fatigue - 10)
    }
    return s
  }
  s.hunger = clamp(s.hunger + r.hunger * hours)
  s.thirst = clamp(s.thirst + r.thirst * hours)
  s.fatigue = clamp(s.fatigue + r.fatigue * hours)
  s.sleepiness = clamp(s.sleepiness + r.sleepiness * hours - s.caffeine * 0.2 * hours)
  s.caffeine = clamp(s.caffeine - 5 * hours)
  // 夜里困到一定程度会自己去睡；白天困到极限也会睡个午觉（但不会睡到早上）
  if (cfg.autoEnabled !== false) {
    const tired = s.sleepiness >= Number(cfg.autoSleepAt ?? 88)
    const nightShaped = inSleepWindow(ms, cfg) && s.sleepiness >= 70
    if (tired || nightShaped) {
      s.asleep = true
      s.sleepUntil = inSleepWindow(ms, cfg) ? nextWakeAt(ms, cfg) : ms + Math.max(1, Number(cfg.sleepHours) || 7) * HOUR
      s.history = [{ at: ms, action: 'sleep' }, ...s.history].slice(0, 10)
    }
  }
  return s
}

/**
 * 把状态推进到 now。按小时切片，最多补 96 小时；
 * 期间没人看着也一样会饿、会困，夜里还会自己睡。
 */
export function settle(state, now = Date.now(), cfg = {}) {
  const s = { ...defaultState(now), ...(state || {}) }
  let from = Number(s.at) || now
  let remaining = Math.min(SETTLE_CAP_HOURS, Math.max(0, (now - from) / HOUR))
  if (!remaining) return { ...s, at: now }
  while (remaining > 1e-6) {
    const step = Math.min(1, remaining)
    Object.assign(s, applyStep(s, from + step * HOUR, step, cfg))
    from += step * HOUR
    remaining -= step
  }
  s.at = now
  return s
}

/** 手动做一个动作（/需求 吃、面板按钮）。睡着时除 wake 外不做。 */
export function applyAction(state, action, now = Date.now(), cfg = {}) {
  const s = { ...state }
  if (action === 'wake') {
    return { ...s, asleep: false, sleepUntil: 0, sleepiness: clamp(20), at: now }
  }
  if (s.asleep) return { ...s, error: '在睡觉' }
  const def = ACTIONS[action]
  if (!def) return { ...s, error: '不认识的动作' }
  const last = s.lastAction?.[action] || 0
  if (now - last < def.minutes * 60_000) {
    return { ...s, error: `${def.label}才刚做过` }
  }
  s.hunger = clamp(s.hunger + (def.hunger || 0))
  s.thirst = clamp(s.thirst + (def.thirst || 0))
  s.fatigue = clamp(s.fatigue + (def.fatigue || 0))
  s.sleepiness = clamp(s.sleepiness + (def.sleepiness || 0))
  if (def.caffeine) s.caffeine = clamp(s.caffeine + def.caffeine)
  s.lastAction = { ...(s.lastAction || {}), [action]: now }
  s.history = [{ at: now, action }, ...(s.history || [])].slice(0, 10)
  s.at = now
  return s
}

/** 到阈值就自己吃/喝/休息/睡；返回 { state, acted }。 */
export function autoAct(state, now = Date.now(), cfg = {}) {
  let s = { ...state }
  const acted = []
  if (cfg.autoEnabled === false || s.asleep) return { state: s, acted }
  const wants = [
    ['eat', s.hunger >= Number(cfg.autoEatAt ?? 85)],
    ['drink', s.thirst >= Number(cfg.autoDrinkAt ?? 85)],
    ['rest', s.fatigue >= Number(cfg.autoRestAt ?? 80)],
  ]
  for (const [action, wanted] of wants) {
    if (!wanted) continue
    const next = applyAction(s, action, now, cfg)
    if (next.error) continue // 刚做过就别连着做
    s = next
    acted.push(action)
  }
  return { state: s, acted }
}

export function isSleeping(state, now = Date.now()) {
  if (!state?.asleep) return false
  if (state.sleepUntil && now >= state.sleepUntil) return false
  return true
}

/** 四个值的一句话（面板和 /需求 用）。 */
export function statusLines(state) {
  const s = state || {}
  const mood = s.asleep ? `在睡觉（到 ${new Date(s.sleepUntil || Date.now()).toTimeString().slice(0, 5)}）` : '醒着'
  return [
    `饿 ${round(s.hunger)} · 渴 ${round(s.thirst)} · 累 ${round(s.fatigue)} · 困 ${round(s.sleepiness)}（0=不缺，100=到极限）`,
    `现在：${mood}${s.caffeine ? `；咖啡因 ${round(s.caffeine)}` : ''}`,
    (s.history || []).slice(0, 4).map((h) => `${new Date(h.at).toTimeString().slice(0, 5)} ${ACTIONS[h.action]?.label || h.action}`).join('，') || '最近没做什么',
  ]
}

/**
 * 注入上下文的一段话。
 * 只在「聊到了相关话题」「有需求到极限」「正在睡觉」时说话，平时返回空串。
 */
export function contextFor(state, text = '', cfg = {}) {
  const s = state || {}
  if (isSleeping(s)) return '（你现在在睡觉，睡得很沉。被叫到只会迷糊地应一句，不会继续聊下去。）'
  const notice = Number(cfg.noticeAt ?? 65)
  const urgent = Number(cfg.urgentAt ?? 85)
  const hit = cfg.contextOnMention !== false && NEED_WORDS.test(String(text || ''))
  const urgentList = NEED_KEYS.filter((key) => s[key] >= urgent)
  if (!hit && !urgentList.length) return ''
  const asked = NEED_KEYS.filter((key) => s[key] >= notice)
  const list = (urgentList.length ? urgentList : asked).map((key) => ({ hunger: '有点饿', thirst: '有点渴', fatigue: '有点累', sleepiness: '有点困' })[key])
  if (!list.length) return ''
  return `（身体状态：${list.join('、')}${urgentList.length ? '，已经到极限了' : ''}。不用说出来，让它影响你回话的力气和语气就行。）`
}

/** 睡着时被叫到的那一句：从几条里挑一条，别每次一模一样。 */
export function sleepReply({ sleepReplyText = '', random = Math.random } = {}) {
  const lines = [
    '唔…在睡觉，晚点再说~',
    '……嗯…困…再睡会儿',
    '（翻了个身）……明天说',
    '睡着了，别推我',
  ]
  const custom = String(sleepReplyText || '').trim()
  if (custom) return custom // 面板里填了就固定用这一句
  return lines[Math.floor(random() * lines.length) % lines.length]
}

/** 自己做的那些事，记一条，之后聊天能想起来（不是通知，是经历）。 */
export function actionNote(action, random = Math.random) {
  const notes = {
    eat: ['自己弄了碗白米饭', '饿了，扒了半碗饭', '半夜饿了，热了口饭'],
    drink: ['灌了一大杯水', '去倒水喝了', '渴得不行，先喝口水'],
    coffee: ['泡了杯咖啡', '喝了口咖啡，人精神点了'],
    rest: ['瘫在沙发上歇了会儿', '趴了一会儿，缓过来了'],
    read: ['翻了会儿书', '看了两页书，眼睛有点酸'],
    out: ['出门走了走', '下去转了一圈'],
    sleep: ['困得不行，先去睡了', '撑不住，睡了'],
  }
  const pool = notes[action] || []
  if (!pool.length) return ''
  return pool[Math.floor(random() * pool.length) % pool.length]
}
