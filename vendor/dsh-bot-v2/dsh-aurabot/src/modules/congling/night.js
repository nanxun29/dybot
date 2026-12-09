import { readFileSync, writeFileSync, renameSync } from 'node:fs'

export const CONGLING_NIGHT_DEFAULTS = {
  dreamsEnabled: true,
  minDreamSleepMinutes: 25,
  cycleMinutes: 90,
  firstStageMinutes: 8,
  deepMinutes: 34,
  deepDecay: 0.28,
  remMinutes: 10,
  remGrowMinutes: 6,
  remMaxMinutes: 28,
  timezone: 'Asia/Shanghai',
  dreamRetentionDays: 30,
}

export const CONGLING_NIGHT_SETTINGS = [
  { key: 'dreamsEnabled', label: '生成并记住梦境', type: 'switch' },
  { key: 'minDreamSleepMinutes', label: '至少睡多久才生成梦境（分钟）', type: 'number' },
  { key: 'cycleMinutes', label: '睡眠周期（分钟）', type: 'number' },
  { key: 'firstStageMinutes', label: '入睡阶段（分钟）', type: 'number' },
  { key: 'deepMinutes', label: '首周期深睡（分钟）', type: 'number' },
  { key: 'deepDecay', label: '后续周期深睡递减（0~1）', type: 'number' },
  { key: 'remMinutes', label: '首周期 REM（分钟）', type: 'number' },
  { key: 'remGrowMinutes', label: '每周期 REM 增长（分钟）', type: 'number' },
  { key: 'remMaxMinutes', label: 'REM 最长（分钟）', type: 'number' },
  { key: 'timezone', label: '梦境日期时区', type: 'text' },
  { key: 'dreamRetentionDays', label: '梦境保留天数', type: 'number' },
]

const STAGES = [
  ['n1', '刚入睡'], ['n2', '浅层睡眠'], ['n3', '深度睡眠'], ['n2', '浅层睡眠'], ['rem', '快速眼动'],
]
const DECAY = { 1: 0.30, 2: 0.22, 3: 0.15, 4: 0.08, 5: 0.03 }
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Number(n) || 0))
const timezoneOf = value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(0); return value } catch { return 'Asia/Shanghai' }
}

function localParts(ts, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ts))
  return Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]))
}

function nightKey(ts, timeZone) {
  const p = localParts(ts, timeZone)
  const date = new Date(Date.UTC(p.year, p.month - 1, p.day - (p.hour < 12 ? 1 : 0)))
  return date.toISOString().slice(0, 10)
}

export function sleepStageAt(sleepAt, sleepUntil, now, settings = {}) {
  if (!(sleepAt > 0 && sleepUntil > sleepAt && now >= sleepAt && now < sleepUntil)) return null
  const cycle = clamp(settings.cycleMinutes ?? 90, 20, 180)
  const n1 = clamp(settings.firstStageMinutes ?? 8, 0, cycle / 2)
  const cycleNo = Math.floor((now - sleepAt) / (cycle * 60_000))
  const deep = Math.min(cycle - n1, Math.max(0, (Number(settings.deepMinutes) || 34) * (1 - clamp(settings.deepDecay ?? 0.28, 0, 0.95) * cycleNo)))
  const rem = Math.min(cycle - n1 - deep, clamp(Number(settings.remMinutes ?? 10) + Number(settings.remGrowMinutes ?? 6) * cycleNo, 0, clamp(settings.remMaxMinutes ?? 28, 0, cycle)))
  const light = Math.max(0, cycle - n1 - deep - rem)
  const segments = [
    [STAGES[0], n1], [STAGES[1], light * 0.6], [STAGES[2], deep], [STAGES[3], light * 0.4], [STAGES[4], rem],
  ].filter(([, minutes]) => minutes > 0)
  const into = (now - sleepAt) / 60_000 - cycleNo * cycle
  let cursor = 0
  for (const [[key, label], minutes] of segments) {
    const end = cursor + minutes
    if (into < end || cursor + 0.001 >= cycle) {
      return { key, label, cycle: cycleNo + 1, progress: clamp((into - cursor) / Math.max(1, minutes), 0, 1) }
    }
    cursor = end
  }
  const [key, label] = STAGES[4]
  return { key, label, cycle: cycleNo + 1, progress: 1 }
}

function initialData() { return { version: 1, active: {}, dreams: {} } }

function chatFromActivity(activity) {
  const chatId = String(activity?.chatId || activity?.chat?.chatId || '')
  const match = /^(private|group):(.+)$/.exec(chatId)
  if (activity?.chat?.chatId === chatId && activity.chat.kind !== 'system') return { ...activity.chat }
  if (!match) return null
  return {
    kind: match[1], chatId,
    ...(match[1] === 'private' ? { userId: match[2] } : { groupId: match[2] }),
    ...(activity.userId ? { userId: String(activity.userId) } : {}),
  }
}

function sameMemoryScope(item, chat) {
  const scope = item?.scope
  if (chat?.platform) {
    const conversationKind = chat.conversation?.kind === 'private' ? 'direct' : chat.conversation?.kind
    return scope?.kind === 'conversation' && scope.platform === chat.platform && scope.accountId === chat.accountId && scope.conversation?.kind === conversationKind && String(scope.conversation?.id) === String(chat.conversation?.id)
  }
  return scope?.kind === 'legacy-conversation' && scope.chatId === chat?.chatId
}

function sleepStart(needsState, now) {
  const last = Array.isArray(needsState?.history) ? needsState.history.find(x => x?.action === 'sleep' && Number(x.at) > 0) : null
  const historyAt = Number(last?.at || 0)
  const wakeAt = Number(needsState?.sleepUntil || 0)
  const usableHistoryAt = historyAt > 0 && wakeAt > historyAt && wakeAt - historyAt <= 48 * 60 * 60_000
  const at = usableHistoryAt ? historyAt : Number(needsState?.at || now)
  return Math.min(now, at)
}

function visibleDreams(data, chatId, now, retentionDays) {
  const list = Array.isArray(data.dreams?.[chatId]) ? data.dreams[chatId] : []
  const cutoff = now - Math.max(1, Number(retentionDays) || 30) * 86_400_000
  const alive = list.map(dream => {
    const age = Math.max(0, (now - Number(dream.createdAt || now)) / 86_400_000)
    const rate = DECAY[clamp(dream.level, 1, 5)] ?? DECAY[3]
    const strength = Math.pow(1 - rate, age)
    return { ...dream, strength, expired: strength < 0.15 || Number(dream.createdAt) < cutoff }
  }).filter(dream => !dream.expired)
  data.dreams[chatId] = alive
  return alive.sort((a, b) => b.createdAt - a.createdAt)
}

/** Adds the Congling sleep-stage/dream layer; sleep and energy remain owned by `needs`. */
export function setupConglingNight(api, { now = Date.now } = {}) {
  const file = api.dataDir('congling-night.json')
  const needs = api.lazy('needs')
  const memory = api.lazy('memory')
  const settings = () => ({ ...CONGLING_NIGHT_DEFAULTS, ...api.settings() })
  let data = initialData()
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (saved?.version === 1 && saved.active && saved.dreams) data = saved
  } catch {}
  const persist = () => {
    try {
      const temp = `${file}.tmp`
      writeFileSync(temp, JSON.stringify(data))
      renameSync(temp, file)
    } catch (error) { api.log?.warn?.('长夜梦境存档失败：', error.message) }
  }
  const currentNeeds = () => {
    try { needs?.refresh?.(); return needs?.state?.() || null } catch { return null }
  }
  const isSleeping = state => Boolean(state?.asleep && (!state.sleepUntil || now() < Number(state.sleepUntil)))

  async function finishDream(chatId, record) {
    if (!settings().dreamsEnabled || !record?.sleepAt || now() - record.sleepAt < Math.max(1, Number(settings().minDreamSleepMinutes) || 25) * 60_000) return
    const chat = record.chat
    if (!chat?.chatId || chat.chatId !== chatId) return
    const key = `${chatId}:${record.sleepAt}`
    if (data.dreams[chatId]?.some(dream => dream.key === key)) return
    const cfg = settings()
    let fragments = []
    try {
      const hits = memory?.recall?.('最近经历 喜好 重要事情', { about: chat.userId || '', chat, limit: 8, effort: false }) || []
      fragments = hits.map(hit => hit?.it).filter(it => it && it.chatId === chatId && sameMemoryScope(it, chat)).map(it => String(it.text || '').slice(0, 100)).filter(Boolean).slice(0, 4)
    } catch {}
    const stage = sleepStageAt(record.sleepAt, record.sleepUntil, Math.max(record.sleepAt, record.sleepUntil - 10 * 60_000), cfg)
    const prompt = [
      '写一段简短、朦胧、第一人称的梦境，最多两句话，不要解释或总结。',
      fragments.length ? `只能把这些同一聊天的记忆碎片作为灵感，不要写出原句：\n${fragments.map(x => `- ${x}`).join('\n')}` : '没有可用的个人记忆，写纯幻想场景，不虚构现实人物、隐私或经历。',
      `梦境节奏参考：${stage?.label || '浅层睡眠'}。`,
    ].join('\n\n')
    let text = ''
    try { text = String(await api.ask({ system: '你是梦境片段生成器，只输出梦境正文。', text: prompt, maxTokens: 180 }) || '').trim().slice(0, 280) } catch {}
    if (!text) text = fragments.length ? `梦里有一段模糊的熟悉感，像是「${fragments[0].slice(0, 45)}」化成了远处的灯影。` : '梦里走进一座漂浮在夜色里的小城，醒来时只记得窗边有风。'
    const dream = {
      key, sleepAt: record.sleepAt, wakeAt: record.sleepUntil, createdAt: now(),
      nightKey: nightKey(record.sleepAt, timezoneOf(cfg.timezone)), stage: stage?.key || 'rem',
      level: 3, text,
    }
    const list = Array.isArray(data.dreams[chatId]) ? data.dreams[chatId] : []
    data.dreams[chatId] = [...list, dream].slice(-40)
    persist()
    try { await memory?.add?.({ text: `梦境：${text}`, tags: ['梦境', dream.nightKey], importance: 0.35, source: 'tool', chat }) } catch (error) { api.log?.warn?.('梦境写入记忆失败：', error.message) }
  }

  async function sync(chat) {
    const state = currentNeeds()
    const chatId = String(chat?.chatId || '')
    const sleeping = isSleeping(state)
    if (sleeping) {
      if (chatId && !data.active[chatId]) data.active[chatId] = { sleepAt: sleepStart(state, now()), sleepUntil: Number(state.sleepUntil) || now(), chat }
    } else {
      const ids = chatId ? [chatId] : Object.keys(data.active)
      for (const id of ids) {
        const record = data.active[id]
        if (!record) continue
        delete data.active[id]
        await finishDream(id, record)
      }
    }
    persist()
    return { state, sleeping }
  }

  api.on('activity', activity => {
    const chat = chatFromActivity(activity)
    if (chat) void sync(chat).catch(error => api.log?.warn?.('长夜状态同步失败：', error.message))
  })
  api.every(60_000, () => sync(null), '长夜梦境')
  api.context(({ chat }) => {
    if (!chat?.chatId || chat.kind === 'system' || !settings().dreamsEnabled) return ''
    const state = currentNeeds()
    if (isSleeping(state)) {
      const at = sleepStart(state, now())
      const stage = sleepStageAt(at, Number(state.sleepUntil), now(), settings())
      return stage ? `【长夜】正在${stage.label}（第 ${stage.cycle} 个周期）。` : ''
    }
    const dreams = visibleDreams(data, chat.chatId, now(), settings().dreamRetentionDays)
    persist()
    const latest = dreams[0]
    return latest ? `【长夜】最近记得的梦（${latest.nightKey}）：${latest.text}` : ''
  })
  api.command({
    name: '长夜', aliases: ['night'], desc: '查看当前睡眠阶段与本聊天最近的梦境',
    run: async (_arg, msg) => {
      const chat = chatFromActivity({ ...msg, chat: msg?.chat || msg })
      if (!chat) return '当前聊天没有可用的梦境记录范围。'
      await sync(chat)
      const state = currentNeeds()
      if (isSleeping(state)) {
        const at = sleepStart(state, now())
        const stage = sleepStageAt(at, Number(state.sleepUntil), now(), settings())
        return stage ? `睡眠阶段：${stage.label} · 第 ${stage.cycle} 个周期；预计 ${new Date(state.sleepUntil).toLocaleTimeString('zh-CN', { timeZone: timezoneOf(settings().timezone), hour: '2-digit', minute: '2-digit' })} 醒。` : '正在睡觉。'
      }
      const latest = visibleDreams(data, chat.chatId, now(), settings().dreamRetentionDays)[0]
      persist()
      return latest ? `最近的梦（${latest.nightKey}）：${latest.text}` : '这个聊天还没有记下梦境。'
    },
  })

  return {
    stage: (state = currentNeeds()) => isSleeping(state) ? sleepStageAt(sleepStart(state, now()), Number(state.sleepUntil), now(), settings()) : null,
    dreams: chatId => visibleDreams(data, String(chatId || ''), now(), settings().dreamRetentionDays),
    sync,
  }
}
