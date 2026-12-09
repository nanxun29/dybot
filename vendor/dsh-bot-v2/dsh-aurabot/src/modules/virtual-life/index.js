import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { defineTool, str } from '../../tools/tools.js'
import { activeProactiveWindow, currentItem, localDate, parseSchedule, resolveTimeZone, scheduleLine } from './schedule.js'
import { expandStageDay, validateStageBundle } from './long-term.js'

const SYSTEM = '你是虚拟人生的日程生成器。只返回 JSON，不要 Markdown。结构为 {"theme":"主题","mood":"心情","outfit":{"style":"风格","summary":"整体描述","items":["单品"]},"timeline":[{"start":"00:00","end":"08:00","activity":"活动","location":"地点","state":"状态","availability":"normal"}],"proactive_windows":[{"id":"lunch","at":"12:30","intent":"自然问候","audience":"private|group|both"}]}。proactive_windows 可为空，最多 8 项；只安排不打扰当前活动的时段，不得安排在 blocked/high 状态，intent 简短具体。timeline 必须连续覆盖 00:00 至 24:00，使用 HH:MM，最后结束时间为 24:00；按人格设定生成真实、日常、不过度戏剧化的一天。outfit 用简短、得体的日常穿搭描述；不确定时可返回 null。'

function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return { byPersona: {}, requirementsByPersona: {}, legacyByDate: {}, legacyRequirements: {} } }
}

const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
const validDate = (value) => {
  const date = String(value || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}

export default {
  id: 'virtual-life',
  name: '虚拟人生',
  version: '0.1.0',
  api: 1,
  description: '将 AstrBot Virtual Life 核心能力移植为 Aurabot 原生模块：每日生活日程、状态注入与查询。',
  defaults: { enabled: true, generateAt: '07:00', timeZone: 'Asia/Shanghai', autoRenewLongTerm: false, renewalLeadDays: 14, replyDelayEnabled: false, maxReplyDelaySeconds: 300 },
  settings: [
    { key: 'enabled', label: '启用虚拟人生', type: 'switch' },
    { key: 'generateAt', label: '每日生成时间', type: 'text', hint: '本地时间 HH:MM' },
    { key: 'timeZone', label: '时区', type: 'text', hint: '例如 Asia/Shanghai' },
    { key: 'autoRenewLongTerm', label: '自动续期长期阶段', type: 'switch', hint: '默认关闭；开启后会在阶段结束前生成并自动批准连续的新阶段' },
    { key: 'renewalLeadDays', label: '续期提前天数', type: 'number', min: 1, max: 90, hint: '默认 14 天，范围 1-90' },
    { key: 'replyDelayEnabled', label: '按当前日程延迟回复', type: 'switch', hint: '默认关闭；开启后低可打扰度短等，blocked 等到当前时段结束但受上限约束' },
    { key: 'maxReplyDelaySeconds', label: '回复最大等待秒数', type: 'number', min: 0, max: 1800 },
  ],
  setup(api) {
    const file = api.dataDir('state.json')
    mkdirSync(api.dataDir(), { recursive: true })
    const state = read(file)
    state.byPersona = object(state.byPersona)
    state.requirementsByPersona = object(state.requirementsByPersona)
    state.legacyByDate = object(state.legacyByDate)
    state.legacyRequirements = object(state.legacyRequirements)
    state.longTerm = object(state.longTerm)
    state.longTerm.stages = Array.isArray(state.longTerm.stages) ? state.longTerm.stages : []
    state.longTerm.drafts = object(state.longTerm.drafts)
    let running = Promise.resolve()
    let lastAttemptAt = 0
    const currentPersonaId = () => {
      const id = api.config()?.persona?.current
      return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id) ? id : null
    }
    const initialPersonaId = currentPersonaId()
    const oldSchedules = object(state.byDate)
    const oldRequirements = object(state.requirements)
    if (Object.keys(oldSchedules).length || Object.keys(oldRequirements).length) {
      if (initialPersonaId) {
        state.byPersona[initialPersonaId] = { ...oldSchedules, ...object(state.byPersona[initialPersonaId]) }
        state.requirementsByPersona[initialPersonaId] = { ...oldRequirements, ...object(state.requirementsByPersona[initialPersonaId]) }
      } else {
        state.legacyByDate = { ...oldSchedules, ...state.legacyByDate }
        state.legacyRequirements = { ...oldRequirements, ...state.legacyRequirements }
      }
      delete state.byDate
      delete state.requirements
      writeFileSync(file, JSON.stringify(state, null, 2))
    }
    const save = () => writeFileSync(file, JSON.stringify(state, null, 2))
    const dateNow = () => localDate(new Date(), resolveTimeZone(api.settings().timeZone))
    const bucket = (root, personaId = currentPersonaId()) => personaId ? Object.hasOwn(root, personaId) ? object(root[personaId]) : {} : null
    const scheduleFor = (date, personaId = currentPersonaId()) => {
      const byDate = bucket(state.byPersona, personaId)
      return byDate && Object.hasOwn(byDate, date) ? byDate[date] : null
    }
    const longTermFor = (date, personaId = currentPersonaId()) => personaId ? expandStageDay(state.longTerm.stages, personaId, date) : null
    const proactiveWindow = (kind, now = new Date()) => {
      if (!api.settings().enabled) return null
      const date = localDate(now, resolveTimeZone(api.settings().timeZone))
      const schedule = scheduleFor(date)
      const window = activeProactiveWindow(schedule, kind, now, api.settings().timeZone)
      if (!window) return null
      const budget = (schedule.proactive_windows || []).filter((item) => item.audience === 'both' || item.audience === kind).length
      return { ...window, date, budget }
    }
    const recentHistory = (date, personaId) => Object.entries(bucket(state.byPersona, personaId) || {})
      .filter(([day, item]) => validDate(day) && day < date && item && typeof item === 'object' && !Array.isArray(item))
      .sort(([a], [b]) => b.localeCompare(a))
      .slice(0, 7)
      .map(([day, item]) => ({ date: day, theme: String(item.theme || ''), mood: String(item.mood || ''), timeline: Array.isArray(item.timeline) ? item.timeline.filter((entry) => entry && typeof entry === 'object').map(({ start, end, activity, location, state: mood }) => ({ start, end, activity, location, state: mood })) : [] }))

    async function generate(date = dateNow(), requirement = '') {
      if (!api.settings().enabled) return { ok: false, message: '虚拟人生模块已关闭' }
      const personaId = currentPersonaId()
      if (!personaId) return { ok: false, message: '当前人格缺少稳定标识，日程暂未生成以避免跨人格混用' }
      lastAttemptAt = Date.now()
      const persona = String(api.core.personas?.current?.() || '').slice(0, 6000)
      const requirements = bucket(state.requirementsByPersona, personaId)
      const history = recentHistory(date, personaId)
      const longTerm = longTermFor(date, personaId)
      const text = await api.ask({ system: SYSTEM, text: `日期：${date}\n人格 ID：${personaId}\n人格设定：${persona || '自然、亲切的虚拟伙伴'}\n管理员要求：${requirement || requirements?.[date] || '无'}\n近期历史日程（同人格）：${JSON.stringify(history)}\n已批准长期安排：${JSON.stringify(longTerm || '无')}\n生成时必须保留其中的固定事件，并遵守阶段约束与里程碑；不要虚构未提供的长期安排。`, maxTokens: 1800 })
      const parsed = parseSchedule(text)
      const byDate = bucket(state.byPersona, personaId)
      byDate[date] = { ...parsed, date, generatedAt: Date.now() }
      if (requirements) delete requirements[date]
      state.byPersona[personaId] = Object.fromEntries(Object.entries(byDate).sort(([a], [b]) => b.localeCompare(a)).slice(0, 14))
      save()
      return { ok: true, schedule: state.byPersona[personaId][date] }
    }
    const enqueue = (fn) => { running = running.then(fn).catch((error) => api.log.error(`虚拟人生：${error.message}`)); return running }
    async function renewLongTerm(target = dateNow()) {
      if (!api.settings().enabled || api.settings().autoRenewLongTerm !== true) return
      const personaId = currentPersonaId()
      if (!personaId) return
      const stages = state.longTerm.stages.filter((item) => item.persona_id === personaId)
      if (!stages.length) return
      const latest = [...stages].sort((a, b) => b.end_date.localeCompare(a.end_date))[0]
      const end = new Date(`${latest.end_date}T00:00:00Z`)
      end.setUTCDate(end.getUTCDate() + 1)
      const startDate = end.toISOString().slice(0, 10)
      if (stages.some((item) => item.start_date >= startDate)) return
      const leadDays = Math.max(1, Math.min(90, Number(api.settings().renewalLeadDays) || 14))
      if (Date.parse(`${startDate}T00:00:00Z`) - Date.parse(`${target}T00:00:00Z`) > leadDays * 86400000) return
      state.longTerm.renewalAttempts = object(state.longTerm.renewalAttempts)
      const attemptKey = `${personaId}:${latest.id}:${latest.end_date}`
      if (Date.now() - Number(state.longTerm.renewalAttempts[attemptKey] || 0) < 24 * 60 * 60_000) return
      state.longTerm.renewalAttempts[attemptKey] = Date.now()
      save()
      const text = await api.ask({ system: '你是长期日程续期规划器。只输出 JSON：{"stages":[{"id":"...","name":"...","kind":"academic|project|custom","summary":"...","start_date":"YYYY-MM-DD","end_date":"YYYY-MM-DD","priority":0,"constraints":[],"weekly_rules":[],"special_dates":[],"special_periods":[],"milestones":[]}]}. 续期第一阶段必须从指定日期开始，并至少覆盖 30 天；连续规划，不得与前阶段重叠。', text: `人格：${String(api.core.personas?.current?.() || '').slice(0, 6000)}\n上一阶段：${JSON.stringify(latest)}\n从 ${startDate} 起续期，当前日期 ${target}。`, maxTokens: 2400 })
      const bundle = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, ''))
      const renewed = validateStageBundle(bundle, personaId, startDate)
      const existingIds = new Set(stages.map((item) => item.id))
      if (renewed.some((item) => existingIds.has(item.id))) throw new TypeError('自动续期阶段 ID 与已有阶段重复')
      if (Date.parse(`${renewed.at(-1).end_date}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`) < 29 * 86400000) throw new TypeError('自动续期阶段须至少覆盖 30 天')
      state.longTerm.stages.push(...renewed)
      save()
      api.log.info(`虚拟人生：人格 ${personaId} 的长期阶段已续期至 ${renewed.at(-1).end_date}`)
    }
    const showSchedule = (schedule) => schedule ? `${scheduleLine(schedule, resolveTimeZone(api.settings().timeZone))}\n${(schedule.timeline || []).map((x) => `${x.start}-${x.end} ${x.activity}（${x.location}）`).join('\n')}${schedule.proactive_windows?.length ? `\n主动窗口：${schedule.proactive_windows.map((x) => `${x.at} ${x.intent}（${x.audience}）`).join('；')}` : ''}` : '该日期还没有已生成的虚拟日程。'

    api.command({
      name: '大时间表', aliases: ['long-term'], desc: '生成或管理待批准的长期阶段',
      run: async (arg, msg) => {
        const input = String(arg || '').trim()
        const split = input.search(/\s/)
        const action = split < 0 ? input : input.slice(0, split)
        const payload = split < 0 ? '' : input.slice(split).trim()
        const personaId = currentPersonaId()
        if (!personaId) return '当前人格缺少稳定标识。'
        const stages = state.longTerm.stages.filter((item) => item.persona_id === personaId)
        if (action === '列表') return stages.length ? stages.map((x) => `${x.id}｜${x.name}｜${x.start_date} 至 ${x.end_date}｜优先级 ${x.priority}`).join('\n') : '当前人格还没有已批准阶段。'
        if (action === '草稿') {
          const draft = state.longTerm.drafts[personaId]
          return draft ? JSON.stringify(draft.stages, null, 2) : '当前人格没有待批准草稿。'
        }
        if (action === '查看') {
          const query = payload.toLocaleLowerCase()
          const stage = stages.find((item) => item.id.toLocaleLowerCase() === query || item.name.toLocaleLowerCase() === query)
          if (!stage) return '找不到完全匹配的阶段；先用 /大时间表 列表查看阶段 ID。'
          return JSON.stringify(stage, null, 2)
        }
        if (!api.isOwner(msg.userId)) return '这个操作只给主人用。'
        if (action === '生成' || action === '导入') {
          try {
            let bundle
            if (action === '导入') bundle = JSON.parse(payload)
            else {
              const text = await api.ask({ system: '你是长期日程规划器。只输出 JSON：{\"stages\":[{\"id\":\"...\",\"name\":\"...\",\"kind\":\"academic|project|custom\",\"summary\":\"...\",\"start_date\":\"YYYY-MM-DD\",\"end_date\":\"YYYY-MM-DD\",\"priority\":0,\"constraints\":[],\"weekly_rules\":[],\"special_dates\":[],\"special_periods\":[],\"milestones\":[]}]}. 阶段必须连续，不得编造用户未给出的日期。', text: `人格：${String(api.core.personas?.current?.() || '').slice(0, 6000)}\
已有阶段：${JSON.stringify(stages)}\\n主人要求：${payload || '基于人格生成合理的未来长期阶段'}`, maxTokens: 2400 })
              bundle = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, ''))
            }
            const draftStages = validateStageBundle(bundle, personaId)
            state.longTerm.drafts[personaId] = { stages: draftStages, createdAt: Date.now(), mode: action === '生成' ? 'append' : 'replace_all' }
            save()
            return `已生成 ${draftStages.length} 个阶段草稿。检查 /大时间表 草稿，确认后用 /大时间表 批准。`
          } catch (error) { return `阶段草稿未保存：${error.message}` }
        }
        if (action === '批准') {
          const draft = state.longTerm.drafts[personaId]
          if (!draft) return '当前人格没有待批准草稿。'
          const ids = new Set(draft.stages.map((x) => x.id))
          const kept = state.longTerm.stages.filter((x) => x.persona_id !== personaId || (draft.mode !== 'replace_all' && !ids.has(x.id)))
          state.longTerm.stages = [...kept, ...draft.stages]
          delete state.longTerm.drafts[personaId]
          save()
          return `已批准 ${draft.stages.length} 个长期阶段。`
        }
        if (action === '拒绝') {
          if (!state.longTerm.drafts[personaId]) return '当前人格没有待批准草稿。'
          delete state.longTerm.drafts[personaId]; save()
          return '已删除待批准草稿。'
        }
        return '用法：/大时间表 生成 [要求]｜导入 JSON｜草稿｜批准｜拒绝｜列表｜查看 阶段ID'
      },
    })

    api.context(({ chat }) => {
      if (!api.settings().enabled || chat.kind === 'system') return ''
      const date = dateNow(), schedule = scheduleFor(date), longTerm = longTermFor(date)
      const timeline = longTerm ? `\n【长期阶段】${longTerm.stage.name}（${longTerm.stage.start_date} 至 ${longTerm.stage.end_date}）${longTerm.constraints.length ? `；约束：${longTerm.constraints.join('、')}` : ''}${longTerm.fixed_events.length ? `；固定安排：${longTerm.fixed_events.map((x) => `${x.start}-${x.end} ${x.title}`).join('、')}` : ''}${longTerm.milestones.length ? `；临近里程碑：${longTerm.milestones.map((x) => `${x.date} ${x.title}`).join('、')}` : ''}` : ''
      return `${scheduleLine(schedule, resolveTimeZone(api.settings().timeZone))}${timeline}`
    })
    api.onDispose(() => api.core.hub?.settleReplyDelay?.())
    api.on('config', () => { if (!api.settings().enabled || !api.settings().replyDelayEnabled) api.core.hub?.settleReplyDelay?.() })
    api.on('reply/delay', (_currentDelay, info) => {
      const cfg = api.settings()
      if (!cfg.enabled || !cfg.replyDelayEnabled || !scheduleFor(dateNow())) return undefined
      const zone = resolveTimeZone(cfg.timeZone), now = new Date()
      const clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now)
      const item = currentItem(scheduleFor(dateNow()), clock)
      if (!item) return undefined
      const [hour, minute] = item.end.split(':').map(Number)
      const endMinute = hour * 60 + minute
      const currentMinute = clock.split(':').reduce((n, part) => n * 60 + Number(part), 0)
      const remainingMs = Math.max(0, (endMinute - currentMinute) * 60_000)
      const capMs = Math.max(0, Math.min(1800, Number(cfg.maxReplyDelaySeconds) || 0)) * 1000
      const availability = String(item.availability || 'normal').toLowerCase()
      const requestedMs = availability === 'blocked' ? remainingMs : availability === 'low' ? 45_000 : availability === 'normal' ? 10_000 : 0
      const delayMs = Math.min(requestedMs, remainingMs, capMs)
      if (delayMs > 0) api.log.info(`按虚拟日程延迟回复 ${info.chatId} ${Math.ceil(delayMs / 1000)} 秒（${availability}）`)
      return delayMs
    })
    api.later(1_000, () => {
      const date = dateNow()
      if (api.settings().enabled && !scheduleFor(date)) enqueue(() => generate(date))
    })
    api.every(60_000, () => {
      if (!api.settings().enabled) return
      const now = new Intl.DateTimeFormat('en-GB', { timeZone: resolveTimeZone(api.settings().timeZone), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())
      const date = dateNow()
      const generateAt = String(api.settings().generateAt || '07:00')
      if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(generateAt) && now === generateAt && !scheduleFor(date) && Date.now() - lastAttemptAt >= 15 * 60_000) enqueue(() => generate(date))
      if (api.settings().autoRenewLongTerm === true) enqueue(() => renewLongTerm(date))
    }, '虚拟人生日程')

    api.command({
      name: '虚拟人生',
      aliases: ['v-life'],
      desc: '查看或管理虚拟人生日程：查看 / 生成 [要求] / 要求 <日期> <内容>',
      run: async (arg, msg) => {
        const [action = '查看', first, ...rest] = String(arg || '').trim().split(/\s+/)
        const readOnly = action === '查看' || action === '穿搭' || action === '查看旧'
        if (!api.settings().enabled && !readOnly) return '虚拟人生模块已关闭；历史日程仍可只读查看。'
        if (action === '查看旧') {
          const date = first
          if (!validDate(date)) return '用法：/虚拟人生 查看旧 YYYY-MM-DD'
          return showSchedule(state.legacyByDate[date])
        }
        if (readOnly) {
          const date = action === '查看' && validDate(first) ? first : dateNow()
          const schedule = scheduleFor(date)
          if (action === '穿搭') {
            if (!schedule) return '今天还没有日程。主人可发 /虚拟人生 生成'
            return schedule.outfit ? `今日穿搭：${schedule.outfit.summary || '未填写'}${schedule.outfit.style ? `\n风格：${schedule.outfit.style}` : ''}${schedule.outfit.items.length ? `\n单品：${schedule.outfit.items.join('、')}` : ''}` : '今日日程没有穿搭信息。'
          }
          return schedule ? showSchedule(schedule) : '今天还没有日程。主人可发 /虚拟人生 生成'
        }
        if (!api.isOwner(msg.userId)) return '这个操作只给主人用'
        if (action === '结算') return api.core.hub?.settleReplyDelay?.(msg.chatId) ? '已立即结算当前等待。' : '当前没有等待中的回复。'
        if (action === '生成') {
          try { const r = await generate(dateNow(), [first, ...rest].filter(Boolean).join(' ')); return r.ok ? `今天的虚拟日程已更新：${r.schedule.theme || '日常'}` : r.message } catch (error) { return `生成失败：${error.message}` }
        }
        if (action === '要求') {
          const date = first
          const text = rest.join(' ').slice(0, 500)
          const dateValue = new Date(`${date}T00:00:00Z`)
          if (!validDate(date) || Number.isNaN(dateValue.getTime()) || dateValue.toISOString().slice(0, 10) !== date || date <= dateNow() || !text) return '用法：/虚拟人生 要求未来日期 YYYY-MM-DD 要求内容'
          const requirements = bucket(state.requirementsByPersona)
          if (!requirements) return '当前人格缺少稳定标识，无法安全保存日程要求。'
          requirements[date] = text
          state.requirementsByPersona[currentPersonaId()] = requirements
          save()
          return `已保存 ${date} 的日程要求。`
        }
        return '用法：/虚拟人生 查看 [YYYY-MM-DD]|查看旧 YYYY-MM-DD|穿搭|生成 [要求]|要求 YYYY-MM-DD 内容'
      },
    })

    api.tool(({ chat }) => !api.settings().enabled || chat.kind === 'system' ? [] : defineTool({
      name: 'get_virtual_daily_schedule',
      description: '查询当前虚拟人生的今日日程与活动状态。',
      properties: { date: str('日期 YYYY-MM-DD，可选，默认今天') },
      execute: async ({ date }) => {
        if (!api.settings().enabled) return { ok: true, message: '虚拟人生模块已关闭。' }
        const selectedDate = String(date || dateNow())
        if (!validDate(selectedDate)) return { ok: false, message: '日期格式无效。' }
        return { ok: true, message: showSchedule(scheduleFor(selectedDate)) }
      },
    }))

    api.tool(({ chat }) => !api.settings().enabled || chat.kind === 'system' ? [] : defineTool({
      name: 'get_long_term_timeline', description: '查询当前人格已批准的长期阶段、大时间表与指定日期安排。',
      properties: { date: str('日期 YYYY-MM-DD，可选，默认今天') },
      execute: async ({ date }) => {
        const selectedDate = String(date || dateNow())
        if (!validDate(selectedDate)) return { ok: false, message: '日期格式无效。' }
        const personaId = currentPersonaId()
        const stages = state.longTerm.stages.filter((item) => item.persona_id === personaId)
        return { ok: true, message: JSON.stringify({ stages, day: longTermFor(selectedDate, personaId) }, null, 2) }
      },
    }))

    api.route('/virtual-life/status', async () => !api.settings().enabled ? ({ ok: true, schedule: null, dates: [] }) : ({ ok: true, schedule: scheduleFor(dateNow()), longTerm: longTermFor(dateNow()), dates: Object.keys(bucket(state.byPersona) || {}) }))
    return { generate, scheduleFor, longTermFor, proactiveWindow, renewLongTerm, state }
  },
}
