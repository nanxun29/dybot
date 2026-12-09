// 成长：兴趣权重、复盘指标、自我训练笔记、上下文注入、分享用由头；以及模块本身「查资料 → 记下来」的闭环。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let G
let growthModule

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-growth-'))
  G = await import('../src/features/growth.js')
  growthModule = (await import('../src/modules/growth/index.js')).default
})

const HOUR = 3_600_000
const DAY = 86_400_000

test('兴趣：同一个话题反复想起会更重，太淡的会被清掉', () => {
  let list = G.mergeInterests([], ['鲸鱼', '白米饭'], 0)
  assert.deepEqual(list.map((x) => x.topic).sort(), ['白米饭', '鲸鱼'])
  const weight = list.find((x) => x.topic === '鲸鱼').weight
  list = G.mergeInterests(list, [{ topic: '鲸鱼', weight: 0.6 }], 0)
  assert.ok(list.find((x) => x.topic === '鲸鱼').weight > weight)
  // 21 天不碰，热度掉一半；120 天前的直接清掉
  assert.ok(G.decayedWeight(0.8, 0, 21 * DAY) < 0.41)
  const old = [{ topic: '过气的梗', weight: 0.9, at: 0 }, { topic: '还在想的', weight: 0.5, at: 130 * DAY }]
  const kept = G.pruneInterests(old, 130 * DAY + HOUR).map((x) => x.topic)
  assert.deepEqual(kept, ['还在想的'])
})

test('复盘指标：长段落、客服腔、盘算的话、emoji 连发都会把分数推高', () => {
  const clean = G.mechanicalReport(['白米饭', '刚睡醒', '在呢'])
  assert.equal(clean.count, 3)
  assert.equal(clean.score, 0)

  const bad = G.mechanicalReport([
    '首先我要说明一下，这个问题其实可以从三个方面来看，希望对你有帮助。',
    '严格来说最合适的回应应该是先共情再给方案，让我想想。',
    '好耶😂😂😂绝了👍👍',
    '白米饭',
    '白米饭',
  ])
  assert.equal(bad.count, 5)
  assert.ok(bad.serviceRate > 0)
  assert.ok(bad.metaRate > 0)
  assert.ok(bad.emojiRate > 0)
  assert.ok(bad.repeatRate > 0)
  assert.ok(bad.score > clean.score)
})

test('自我训练笔记：去重、新的在前、封顶', () => {
  let lessons = G.mergeLessons([], ['超过四十字就拆开', '别连发三个 emoji'], 0)
  assert.equal(lessons.length, 2)
  assert.equal(lessons[0].text, '超过四十字就拆开')
  // 意思一样的不重复记
  lessons = G.mergeLessons(lessons, ['超过四十字就拆开吧'], 1)
  assert.equal(lessons.length, 2)
  // 封顶
  const many = ['少问句号', '别复述对方', '不许用破折号', '一条别超过两行', '群里少发表情', '别把心里话打出来', '不懂就说不懂', '别装懂', '少用语气词', '别抢话', '别总结对话', '别报菜单', '别每次都反问', '深夜少发语音']
  for (const text of many) lessons = G.mergeLessons(lessons, [text], 2)
  assert.equal(lessons.length, 12)
})

test('上下文只放她自己的东西，有字数预算', () => {
  const text = G.growthContext({
    interests: [{ topic: '鲸鱼', weight: 0.8, at: Date.now() }, { topic: '台风', weight: 0.5, at: Date.now() }],
    discoveries: [{ topic: '鲸鱼', gist: '鲸鱼睡觉时一半脑子醒着', take: '难怪我总累', at: Date.now() }],
    lessons: [{ text: '别把盘算的话打出来' }],
  })
  assert.match(text, /惦记/)
  assert.match(text, /一半脑子醒着/)
  assert.match(text, /别把盘算的话打出来/)
  assert.match(text, /不是别人交代的任务/)

  const long = G.growthContext(
    { interests: [{ topic: '很长的话题'.repeat(10), weight: 1, at: Date.now() }], discoveries: [], lessons: [{ text: 'x'.repeat(60) }] },
    { maxChars: 90 },
  )
  assert.ok(long.length <= 90)
})

test('分享用由头：只用新鲜的、没分享过的，用过就不再给', () => {
  const now = Date.now()
  const fresh = { gist: '鲸鱼睡觉一半脑醒着', take: '难怪我累', at: now - HOUR, score: 0.9 }
  const stale = { gist: '三天前看到的', at: now - 72 * HOUR, score: 1 }
  const used = { gist: '已经提过了', at: now - HOUR, score: 1, sharedAt: now }
  assert.equal(G.pickShare([stale, used, fresh], { now })?.gist, fresh.gist)
  assert.equal(G.pickShare([stale, used], { now }), null)
})

test('贴吧：吧页那堆杂行里只挑出标题和摘要', () => {
  const raw = [
    { text: '置顶在南沙群岛安塘滩以东看到了一群海豚\n点击查看精彩视频', href: 'https://tieba.baidu.com/p/1?x=1' },
    { text: '狗咬我233\n回复于2024-09-10\n关注\n这些骨头是什么\n家里渔船拖网拖到一些奇怪的东西\n1', href: 'https://tieba.baidu.com/p/2' },
    { text: '回复于2024-09-10\n关注\n4', href: 'https://tieba.baidu.com/p/3' },
    { text: '坐标葫芦岛，海边发现一具尸体\n已被海浪冲得不像样', href: 'https://tieba.baidu.com/p/4' },
  ]
  const out = G.parseTiebaThreads(raw, 5)
  assert.equal(out.length, 3)
  assert.equal(out[0].title, '在南沙群岛安塘滩以东看到了一群海豚')
  assert.equal(out[0].url, 'https://tieba.baidu.com/p/1')
  assert.ok(out.some((t) => t.title === '坐标葫芦岛，海边发现一具尸体'))
  assert.ok(!out.some((t) => /关注|回复于/.test(t.title)))
})

test('普通人模式：新闻、政治、公告不看不学', () => {
  assert.equal(G.isEverydayTopic('猫为什么踩奶'), true)
  assert.equal(G.isEverydayTopic('台风怎么命名'), true)
  for (const t of ['美国大选最新消息', '百度贴吧持续强化网络乱象治理', '国庆回血计划活动开始了', '某地通报一起交通事故']) {
    assert.equal(G.isEverydayTopic(t), false, t)
  }
  assert.equal(G.digestPopular([{ title: '央视新闻联播' }, { title: '猜梗挑战', bvid: 'x' }]).length, 1)
})

test('自主活动：按权重挑，全关掉就不挑', () => {
  assert.equal(G.pickActivity({ enabled: { lookup: false, popular: true, tieba: false }, random: () => 0 }), 'popular')
  assert.equal(G.pickActivity({ enabled: { lookup: true, popular: false, tieba: false }, random: () => 0.9 }), 'lookup')
  assert.equal(G.pickActivity({ enabled: { lookup: false, popular: false, tieba: true }, random: () => 0 }), 'tieba')
  assert.equal(G.pickActivity({ enabled: { lookup: false, popular: false, tieba: false } }), '')
})

test('热门和搞笑吧：整理成她能看到的样子', () => {
  const hot = G.digestPopular([{ title: '猜梗挑战', owner: { name: '某UP' }, stat: { view: 1234 }, bvid: 'BV1xx' }, { title: '' }])
  assert.deepEqual(hot, [{ title: '猜梗挑战', author: '某UP', play: 1234, bvid: 'BV1xx' }])
  assert.equal(G.pickFunBar({ bars: ['弱智', '搞笑'], random: () => 0 }), '弱智')
  assert.equal(G.pickFunBar({ bars: ['弱智', '搞笑'], interests: ['碧蓝之海吧的漫画'], random: () => 0.9 }), '搞笑')
  assert.equal(G.pickFunBar({ bars: ['弱智', '碧蓝之海'], interests: ['碧蓝之海'], random: () => 0.9 }), '碧蓝之海')
})

// ---------------- 模块闭环 ----------------

function stubApi({ answers = [] } = {}) {
  const calls = { ask: [], events: [], tools: [], routes: new Map(), contexts: [] }
  let answerIndex = 0
  const api = {
    id: 'growth',
    config: () => ({ enabled: true, ownerName: '主人', ownerQQ: '10001', speakUp: { awakeFrom: 0, awakeTo: 24 }, bili: { enabled: false } }),
    settings: () => ({ ...growthModule.defaults, ...(calls.settings || {}) }),
    dataDir: (...parts) => {
      calls.dir ||= mkdtempSync(join(tmpdir(), 'aurabot-growth-mod-'))
      return join(calls.dir, ...parts)
    },
    log: { info() {}, warn() {}, debug() {}, error() {} },
    lazy: () => calls.memory || null,
    ask: async (opts) => {
      calls.ask.push(opts)
      return answers[Math.min(answerIndex++, answers.length - 1)]
    },
    context: (fn) => calls.contexts.push(fn),
    tool: (fn) => calls.tools.push(fn),
    rule: () => {},
    command: () => {},
    every: () => {},
    route: (path, fn) => calls.routes.set(path, fn),
    on: (name, fn) => calls.events.push({ name, fn }),
    isOwner: (id) => String(id) === '10001',
    core: { hub: { chatLogOf: () => calls.chatLog || [] }, personas: { current: () => '你是大肥鱼。' }, http: { query: () => ({}), body: async () => ({}) } },
  }
  return { api, calls }
}

test('模块：查一次维基百科，记下见闻和兴趣，上下文里能看见', async () => {
  const { api, calls } = stubApi({ answers: ['{"understood":"鲸鱼睡觉时一半大脑保持清醒","take":"难怪我早上还是困","want":0.7}'] })
  const events = []
  calls.memory = { list: () => [], addEvent: (e) => events.push(e) }
  const realFetch = global.fetch
  global.fetch = async (url) => ({
    ok: true,
    json: async () => (String(url).includes('zh.wikipedia.org/api/rest_v1')
      ? { title: '鲸', extract: '鲸是生活在海洋中的哺乳动物，睡眠时大脑两半球交替休息。', content_urls: { desktop: { page: 'https://zh.wikipedia.org/wiki/鲸' } } }
      : {}),
  })
  try {
    const mod = growthModule.setup(api)
    const r = await mod.learn('鲸鱼怎么睡觉')
    assert.equal(r.ok, true)
    assert.match(r.message, /一半大脑/)
    assert.equal(events.length, 1)
    assert.match(events[0].text, /自己查了/)
    const line = calls.contexts[0]({ chat: { kind: 'private', chatId: 'private:10001' } })
    assert.match(line, /一半大脑/)
    // 学到的内容可以当主动搭话的由头；只有真说出口才算用过
    const share = mod.nextShare('reserve')
    assert.match(share, /一半大脑/)
    assert.equal(mod.nextShare('release'), '')
    assert.equal(mod.nextShare('reserve'), share, '没说成，下次还能再提')
    assert.match(mod.nextShare('commit'), /^$/)
    assert.equal(mod.nextShare('reserve'), '', '说出口了就不再反复提同一件')
  } finally {
    global.fetch = realFetch
  }
})

test('模块：查不到东西就不记，绝不硬编', async () => {
  const { api } = stubApi({ answers: ['{"understood":"不该出现的概括"}'] })
  const realFetch = global.fetch
  global.fetch = async () => ({ ok: false, json: async () => ({}) })
  try {
    const mod = growthModule.setup(api)
    const r = await mod.learn('一个查不到的东西')
    assert.equal(r.ok, false)
    assert.equal(mod.state().discoveries.length, 0)
    assert.equal(mod.state().interests.length, 0)
  } finally {
    global.fetch = realFetch
  }
})

test('模块：主人让她查新闻政治，直接不看', async () => {
  const { api } = stubApi()
  const mod = growthModule.setup(api)
  const r = await mod.learn('美国大选最新消息')
  assert.equal(r.ok, false)
  assert.equal(mod.state().discoveries.length, 0)
})


test('模块：晚上复盘今天的原话，写进给自己的要求', async () => {
  const botLines = Array.from({ length: 10 }, (_, i) => ({
    who: 'bot',
    text: i % 2 ? '首先，这个问题可以从三个角度理解，希望对你有帮助。' : '好耶😂😂😂',
  }))
  const { api, calls } = stubApi({ answers: ['["超过四十字就拆成两条","别连发三个 emoji"]'] })
  calls.chatLog = botLines
  const mod = growthModule.setup(api)
  const r = await mod.review('2026-10-31')
  assert.equal(r.ok, true)
  assert.equal(mod.state().lessons.length, 2)
  assert.equal(mod.state().reviews[0].day, '2026-10-31')
  assert.ok(mod.state().reviews[0].score > 0)
  assert.match(calls.ask[0].text, /形式指标/)
})

test('模块：主人纠正一句，当场记下来，别人说不算', async () => {
  const { api, calls } = stubApi()
  const mod = growthModule.setup(api)
  const handler = calls.events.find((e) => e.name === 'message').fn
  handler({ text: '你把思考过程发出来了，沉默不用打字', userId: '10001' })
  assert.equal(mod.state().lessons.length, 1)
  assert.match(mod.state().lessons[0].text, /纠正过/)
  handler({ text: '你别老是问这种问题', userId: '99999' })
  assert.equal(mod.state().lessons.length, 1)
})
