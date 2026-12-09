// 内置模块：成长。她自己惦记什么、主动去查明白了什么、以及从自己的回话里总结出什么。
//
// 三件事都在这里：
//   1) 兴趣：从她读的东西、身边人常提的事里长出来（纯权重，不是关键词表）；
//   2) 见闻：定时（或她想查时）去维基百科 / B 站读真的内容，用自己的话记下「懂了什么、我怎么看」；
//   3) 自我复盘：晚上看一遍自己今天打的字（形式指标 + 原话），给自己写两三条能马上改的要求。
// 三条都会通过 api.context 悄悄进她的上下文，也会当主动搭话的由头（见 features/companion.js）。
//
// 边界：只读公开内容，不编造；读到什么写什么，读不到就这一轮算了。所有写入都在 modules-data/growth/。

import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { createBiliApi } from '../../bili/api.js'
import { defineTool, str } from '../../tools/tools.js'
import { execFile } from 'node:child_process'
import { createEgoBrowser } from '../../douyin/ego-browser.js'
import {
  addDiscovery,
  digestPopular,
  isEverydayTopic,
  pickFunBar,
  parseTiebaThreads,
  pickActivity,
  clamp01,
  dayKey,
  growthContext,
  mechanicalReport,
  mergeInterests,
  mergeLessons,
  normalizeTopic,
  parseModelJson,
  pickShare,
  plainReply,
  pruneInterests,
  topInterests,
} from '../../features/growth.js'

const MAX_DISCOVERIES = 60
const MAX_LESSONS = 12
const MAX_REVIEWS = 14
// 主人纠正她时容易出现的说法（只认主人，避免被别人带节奏）
const CORRECTION = /别(这么|老|总|再)?(说|发|用|问|解释|加|背|喊)|不要(总|老|一直)?(问|解释|复述|加|发)|太(机械|假|生硬|像机器人)|像(个)?机器人|你(有点|太)?(出戏|机械|假)|思考过程|说人话|打字(就|别)/

function emptyState() {
  return { version: 1, day: '', runs: 0, lastLearnAt: 0, lastReviewDay: '', interests: [], discoveries: [], lessons: [], reviews: [] }
}

/** 只留下认识的字，防手改坏文件把启动拖挂。 */
function sanitize(raw) {
  const state = emptyState()
  if (!raw || typeof raw !== 'object') return state
  state.day = typeof raw.day === 'string' ? raw.day.slice(0, 10) : ''
  state.runs = Number.isFinite(Number(raw.runs)) ? Math.max(0, Number(raw.runs)) : 0
  state.lastLearnAt = Number.isFinite(Number(raw.lastLearnAt)) ? Number(raw.lastLearnAt) : 0
  state.lastReviewDay = typeof raw.lastReviewDay === 'string' ? raw.lastReviewDay.slice(0, 10) : ''
  state.interests = (Array.isArray(raw.interests) ? raw.interests : [])
    .filter((item) => item && typeof item.topic === 'string' && item.topic.trim())
    .slice(0, 40)
    .map((item) => ({ topic: normalizeTopic(item.topic), weight: clamp01(item.weight, 0.3), at: Number(item.at) || Date.now(), hits: Number(item.hits) || 1 }))
  state.discoveries = (Array.isArray(raw.discoveries) ? raw.discoveries : [])
    .filter((item) => item && typeof item.gist === 'string' && item.gist.trim())
    .slice(0, MAX_DISCOVERIES)
    .map((item) => ({
      id: String(item.id || '').slice(0, 12),
      topic: normalizeTopic(item.topic),
      gist: String(item.gist).slice(0, 200),
      take: String(item.take || '').slice(0, 60),
      source: String(item.source || '').slice(0, 80),
      url: String(item.url || '').slice(0, 300),
      score: clamp01(item.score, 0.5),
      at: Number(item.at) || Date.now(),
      ...(item.sharedAt ? { sharedAt: Number(item.sharedAt) } : {}),
    }))
  state.lessons = (Array.isArray(raw.lessons) ? raw.lessons : [])
    .filter((item) => item && typeof item.text === 'string' && item.text.trim())
    .slice(0, MAX_LESSONS)
    .map((item) => ({ id: String(item.id || '').slice(0, 12), text: String(item.text).slice(0, 60), kind: ['style', 'behavior', 'knowledge'].includes(item.kind) ? item.kind : 'behavior', from: String(item.from || 'review').slice(0, 20), at: Number(item.at) || Date.now() }))
  state.reviews = (Array.isArray(raw.reviews) ? raw.reviews : []).filter((item) => item && item.day).slice(0, MAX_REVIEWS)
  return state
}

export default {
  id: 'growth',
  name: '成长（自学与复盘）',
  version: '1.0.0',
  api: 1,
  description: '她会自己惦记一些事、去查明白、晚上复盘自己说的话；兴趣、见闻和自我要求会悄悄影响聊天',
  tab: 'mood',
  files: ['features/growth.js', 'bili/api.js'],
  defaults: {
    enabled: true,
    learnEveryHours: 5,
    maxLearnPerDay: 2,
    useBili: true,
    usePopular: true,
    useTieba: true,
    useTwitter: false,
    selfReview: true,
    reviewAt: '23:40',
    shareWithOwner: true,
  },
  settings: [
    { key: 'enabled', label: '让她自己学点东西', type: 'switch', hint: '关了之后只保留已有的兴趣和自我要求，不再主动查、也不再复盘' },
    { key: 'learnEveryHours', label: '多久自己去看看', type: 'number', hint: '小时；默认 5，太短会多花模型额度' },
    { key: 'maxLearnPerDay', label: '每天最多查几次', type: 'number' },
    { key: 'useBili', label: '查不到时去 B 站找视频', type: 'switch', hint: '维基百科没有的内容，用 B 站视频简介和字幕补' },
    { key: 'usePopular', label: '自己刷 B 站热门（看梗）', type: 'switch', hint: '看看现在在玩什么梗，热评里学两句' },
    { key: 'useTieba', label: '自己逛贴吧', type: 'switch', hint: '走本机 ego-lite（你登录过的那个浏览器），约 20~60 秒一次' },
    { key: 'useTwitter', label: '自己刷推特', type: 'switch', hint: '需要本机 twitter-cli 已登录；取不到就跳过，默认关' },
    { key: 'selfReview', label: '每晚复盘自己说的话', type: 'switch' },
    { key: 'reviewAt', label: '复盘时间', type: 'text', hint: '本地时间 HH:MM' },
    { key: 'shareWithOwner', label: '看到新鲜的可以当由头主动提', type: 'switch', hint: '还是走主动搭话的次数，不会多发消息' },
  ],
  setup(api) {
    const file = api.dataDir('growth.json')
    const memory = api.lazy('memory')
    let state = emptyState()
    try {
      state = sanitize(JSON.parse(readFileSync(file, 'utf8')))
    } catch {}
    let busy = false
    const now = () => Date.now()
    const settings = () => api.settings()
    const owner = () => api.config().ownerName || '主人'
    const persona = () => String(api.core.personas?.current?.() || '').slice(0, 1200)

    function persist() {
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(state))
      renameSync(tmp, file)
    }
    // 每天归零次数（学习额度按自然日算）
    function today() {
      const day = dayKey()
      if (state.day !== day) Object.assign(state, { day, runs: 0 })
      return day
    }

    // ---------------- 读真的内容 ----------------
    /** 维基百科摘要；消歧义、空条目当没查到。 */
    async function readWiki(topic) {
      const headers = { 'user-agent': 'Aurabot/1.1 (self-study; contact: owner)' }
      const summary = async (title) => {
        const r = await fetch(`https://zh.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`, { headers, signal: AbortSignal.timeout(9000) })
        if (!r.ok) return null
        const j = await r.json()
        const text = String(j.extract || '').trim()
        if (!text || j.type === 'disambiguation') return null
        return { gist: text.slice(0, 1500), source: `维基百科·${j.title || title}`, url: j.content_urls?.desktop?.page || '' }
      }
      const direct = await summary(topic)
      if (direct) return direct
      const r = await fetch(`https://zh.wikipedia.org/w/api.php?action=opensearch&format=json&limit=3&search=${encodeURIComponent(topic)}`, { headers, signal: AbortSignal.timeout(9000) })
      if (!r.ok) return null
      const [, titles = []] = await r.json()
      for (const title of titles.slice(0, 2)) {
        const found = await summary(title)
        if (found) return found
      }
      return null
    }

    /** B 站：搜一个视频，读简介和字幕（有字幕才算「读到了东西」）。 */
    async function readBili(topic) {
      if (!api.config().bili?.enabled || !settings().useBili) return null
      const bili = createBiliApi({ getCookie: () => api.config().bili?.cookie || '', log: api.log })
      const list = await bili.search(topic)
      const top = (list || []).sort((a, b) => (b.play || 0) - (a.play || 0))[0]
      if (!top) return null
      const info = await bili.view({ bvid: top.bvid })
      const subtitle = await bili.subtitle({ bvid: info.bvid, aid: info.aid, cid: info.cid }).catch(() => '')
      const text = [info.desc || top.desc || '', subtitle].filter(Boolean).join('\n').trim()
      if ([...text].length < 40) return null
      return { gist: text.slice(0, 2200), source: `B站《${info.title || top.title}》`, url: `https://www.bilibili.com/video/${info.bvid}` }
    }

    /** 按顺序试来源，全都不行返回 null（这一轮就算了，绝不编）。 */
    async function readAbout(topic) {
      if (!isEverydayTopic(topic)) return null // 新闻/政治不查
      for (const source of [() => readWiki(topic), () => readBili(topic)]) {
        try {
          const found = await source()
          if (found?.gist) return found
        } catch (error) {
          api.log.debug(`查「${topic}」的这条路没通：`, error.message)
        }
      }
      return null
    }

    // ---------------- 自己找点事做：热门 / 热帖 / 推特 ----------------
    /** B 站热门：拿一个热门视频 + 热评，梗基本都在标题和评论里。 */
    async function readPopular() {
      if (settings().usePopular === false || !api.config().bili?.enabled) return null
      const bili = createBiliApi({ getCookie: () => api.config().bili?.cookie || '', log: api.log })
      const list = digestPopular(await bili.popular({ ps: 20 }), 8)
      if (!list.length) return null
      const pick = list.find((v) => !state.discoveries.some((d) => d.topic && v.title.includes(d.topic.slice(0, 6)))) || list[0]
      const info = await bili.view({ bvid: pick.bvid }).catch(() => null)
      const comments = info?.aid ? await bili.comments(info.aid, { limit: 8 }).catch(() => []) : []
      const gist = [
        `热门视频《${pick.title}》 UP主 ${pick.author} 播放 ${pick.play}`,
        info?.desc ? `简介：${String(info.desc).slice(0, 300)}` : '',
        comments.length ? '热评：\n' + comments.slice(0, 6).map((c) => `${c.name}：${c.text}`).join('\n') : '',
      ].filter(Boolean).join('\n')
      return { gist, source: 'B站热门', url: pick.bvid ? `https://www.bilibili.com/video/${pick.bvid}` : '', topic: pick.title.slice(0, 20) }
    }


    /** 贴吧：走本机 ego-lite，去她爱看的几个搞笑/动漫吧逛一圈。 */
    async function readTieba() {
      if (settings().useTieba === false) return null
      const interests = topInterests(state.interests, now(), 6).map((x) => x.topic)
      const bar = pickFunBar({ interests })
      if (!bar) return null
      const browser = createEgoBrowser({ spaceName: `aurabot-browse-${Date.now().toString(36)}`, profileDir: 'browse', timeoutMs: 45_000 })
      try {
        await browser.open()
        let threads = []
        for (let attempt = 0; attempt < 2 && !threads.length; attempt += 1) {
          try {
            await browser.goto(`https://tieba.baidu.com/f?kw=${encodeURIComponent(bar)}&ie=utf-8`, 30_000)
            await browser.waitFor('a[href*="/p/"]', 12_000)
            const raw = await browser.evaluate(`(() => [...document.querySelectorAll('a[href*="/p/"]')].slice(0, 40).map((a) => ({ text: (a.innerText || '').slice(0, 200), href: a.href })))()`)
            threads = parseTiebaThreads(raw, 5)
          } catch (error) {
            api.log.debug(`逛「${bar}吧」第 ${attempt + 1} 次没打开：`, error.message)
          }
        }
        if (!threads.length) return null
        const gist = `贴吧「${bar}吧」：\n` + threads.slice(0, 4).map((t, i) => `${i + 1}. ${t.title}${t.snippet ? '——' + t.snippet : ''}`).join('\n')
        return { gist, source: '百度贴吧', url: threads[0].url, topic: `${bar}吧` }
      } finally {
        await browser.close().catch(() => {})
      }
    }

    /** 推特：走本机 twitter-cli（需要已登录）；拿不到就算这次没看成。 */
    async function readTwitter() {
      if (settings().useTwitter !== true) return null
      const query = format(queryForTwitter())
      if (!query) return null
      const out = await new Promise((resolve) => {
        execFile('twitter', ['search', query, '-n', '5', '-f', 'json'], { timeout: 20_000 }, (error, stdout) => resolve(error ? '' : String(stdout || '')))
      })
      const parsed = parseModelJson(out, null)
      const rows = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed) ? parsed : []
      const texts = rows.map((x) => String(x?.text || x?.full_text || '')).filter(Boolean).slice(0, 5)
      if (!texts.length) return null
      return { gist: texts.join('\n').slice(0, 1200), source: '推特', url: '', topic: query.slice(0, 20) }
    }
    function queryForTwitter() {
      return topInterests(state.interests, now(), 1).map((x) => x.topic)[0] || ''
    }
    function format(v) {
      return String(v || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 40)
    }

    // ---------------- 她想弄明白什么 ----------------
    async function pickCuriosity() {
      const interested = topInterests(state.interests, now(), 5).map((item) => item.topic)
      const done = state.discoveries.slice(0, 4).map((item) => item.topic)
      const around = (memory?.list?.('') || [])
        .filter((m) => /喜欢|爱|在玩|在看|追|想|讨厌/.test(String(m.text || '')))
        .slice(-6)
        .map((m) => String(m.text).slice(0, 30))
      const out = await api.ask({
        system: `你叫大肥鱼。${persona()}`,
        text: `你现在闲着，有点想知道点什么。\n你平时最惦记的：${interested.join('、') || '还没什么'}\n你已经弄明白过的：${done.join('、') || '暂无'}\n身边人提过的事：${around.join('；') || '暂无'}\n\n挑一个你现在真想弄明白的具体东西（可以很日常，比如「鲸鱼怎么睡觉」「台风怎么命名」），不要问关于你自己或身边人的事，不要问时事新闻。只输出这个词或短句，不超过 15 个字。`,
        maxTokens: 60,
        temperature: 0.9,
      })
      const picked = normalizeTopic(String(out || '').split('\n').map((line) => line.trim()).find(Boolean) || '')
      if (picked && isEverydayTopic(picked)) return picked
      // 模型没给出能用的词时退到几个具体的小问题：宁可学点小的，也别这一轮白跑
      const fallback = ['鲸鱼怎么睡觉', '台风怎么命名', '咖啡因多久代谢完', '方便面为什么是弯的', '猫为什么踩奶']
      return fallback.find((topic) => !done.includes(topic)) || ''
    }

    // ---------------- 学一次 ----------------
    async function learn(topicArg = '') {
      if (!settings().enabled) return { ok: false, message: '成长模块关着' }
      if (busy) return { ok: false, message: '上一轮还没完' }
      busy = true
      try {
        today()
        const perDay = Math.max(1, Number(settings().maxLearnPerDay) || 2)
        if (!topicArg && state.runs >= perDay) return { ok: false, message: '今天已经看得够多了，明天再说' }
        // 她是个普通人：新闻、政治、社会事件不主动看
        if (topicArg && !isEverydayTopic(topicArg)) return { ok: false, message: '这种新闻政治的不看' }
        // 自己找事做：带兴趣去查 / 刷 B 站热门 / 逛 V2EX / 逛贴吧（推特默认关）
        const activity = topicArg ? 'lookup' : pickActivity({ enabled: { lookup: true, popular: settings().usePopular !== false, tieba: settings().useTieba !== false } })
        let found = null
        let topic = normalizeTopic(topicArg)
        if (activity === 'popular') found = await readPopular().catch((error) => (api.log.debug('刷热门失败：', error.message), null))
        else if (activity === 'tieba') found = await readTieba().catch((error) => (api.log.debug('逛贴吧失败：', error.message), null))
        else if (settings().useTwitter === true && Math.random() < 0.3) found = await readTwitter().catch(() => null)
        if (found) topic = normalizeTopic(found.topic || found.source)
        else {
          topic = topic || (await pickCuriosity())
          if (!topic) {
            state.lastLearnAt = now() // 别每分钟追一次模型
            persist()
            api.log.info('自学：这次没想好要查什么，过几小时再试')
            return { ok: false, message: '这次没想好看什么' }
          }
          found = await readAbout(topic)
        }
        if (!found) {
          api.log.info(`自己查「${topic}」没查到东西，这次算了`)
          state.lastLearnAt = now()
          persist()
          return { ok: false, message: `没查到「${topic}」的靠谱内容` }
        }
        if (!isEverydayTopic(`${topic} ${found.gist}`)) {
          api.log.info(`抓回来的「${topic}」是新闻政治，扔了`)
          state.lastLearnAt = now()
          persist()
          return { ok: false, message: '全是新闻政治，看别的去' }
        }
        const out = await api.ask({
          system:
            '你在读一段真实资料，读完用自己的话说两件事。只依据这段资料，不要补充资料里没有的东西，不要编。'
            + '只输出 JSON：{"understood":"一两句客观的概括，不超过 60 字","take":"你自己对此的想法或吐槽，用大肥鱼的口吻（短句、直、不卖萌、不用 emoji），不超过 30 字","want":0~1 你现在对这个话题有多想继续了解}。',
          text: `话题：${topic}\n资料（${found.source}）：\n${found.gist}`,
          maxTokens: 500,
          temperature: 0.6,
        })
        const parsed = parseModelJson(out, null)
        const gist = String(parsed?.understood || '').replace(/\s+/g, ' ').trim().slice(0, 120)
        if (!gist) throw new Error('模型没给出能用的概括')
        const take = String(parsed?.take || '').replace(/\s+/g, ' ').trim().slice(0, 60)
        const want = clamp01(parsed?.want, 0.5)
        const added = addDiscovery(state.discoveries, { topic, gist, take, source: found.source, url: found.url, score: 0.4 + want * 0.6 }, now(), { cap: MAX_DISCOVERIES })
        state.discoveries = added.list
        state.interests = pruneInterests(mergeInterests(state.interests, [{ topic, weight: 0.35 + want * 0.4 }], now()))
        if (!topicArg) state.runs += 1
        state.lastLearnAt = now()
        persist()
        memory?.addEvent?.({ text: `自己查了「${topic}」：${gist.slice(0, 60)}`, tags: ['自学'], importance: 0.4 })
        api.log.info(`自己逛了逛（${found.source}）：${gist.slice(0, 40)}`)
        return { ok: true, message: `看明白了：${gist}`, topic, source: found.source, discovery: state.discoveries[0] }
      } catch (error) {
        state.lastLearnAt = now()
        try { persist() } catch {}
        api.log.warn('自学报错：', error.message)
        return { ok: false, message: error.message }
      } finally {
        busy = false
      }
    }

    // ---------------- 晚上复盘自己说的话 ----------------
    async function review(day = dayKey()) {
      if (busy) return { ok: false, message: '上一轮还没完' }
      busy = true
      try {
        const lines = api.core.hub.chatLogOf(day)
        const texts = lines.filter((l) => l && l.who === 'bot' && l.text).map((l) => plainReply(l.text)).filter((t) => t && t !== '[沉默]' && t !== '沉默')
        const report = mechanicalReport(texts)
        if (report.count < 8) return { ok: false, message: `今天只说了 ${report.count} 句，先不复盘` }
        const samples = texts.slice(-40).join('\n').slice(0, 3000)
        const out = await api.ask({
          system:
            '你在复盘自己今天在 QQ 上打的字。下面是形式指标和你的原话。'
            + '找出最影响「像真人随手打的」的 2~3 个具体毛病，写成给自己的短指令：每条不超过 25 字，具体、马上能改（比如「超过四十字就拆成两条」「别在一条里连发三个 emoji」「别把心里盘算的话打出来」）。'
            + '不要写「要自然一点」「多共情」这种空话，不要评价别人，不要提指标数字。只输出 JSON 数组，元素是字符串。',
          text: `形式指标：${JSON.stringify(report)}\n\n今天的原话：\n${samples}`,
          maxTokens: 500,
          temperature: 0.4,
        })
        const raw = parseModelJson(out, [])
        const incoming = (Array.isArray(raw) ? raw : []).map((text) => String(typeof text === 'string' ? text : text?.text || '')).filter(Boolean)
        if (!incoming.length) return { ok: false, message: '这次没总结出东西' }
        state.lessons = mergeLessons(state.lessons, incoming.map((text) => ({ text, kind: 'style', from: 'review' })), now(), { cap: MAX_LESSONS })
        state.reviews = [{ day, at: now(), ...report }, ...state.reviews.filter((r) => r.day !== day)].slice(0, MAX_REVIEWS)
        state.lastReviewDay = day
        persist()
        api.log.info(`复盘了自己今天的 ${report.count} 句：机械感 ${report.score}，新记下 ${incoming.length} 条要求`)
        return { ok: true, message: `复盘完了（${report.count} 句，机械感 ${report.score}）：${state.lessons.slice(0, 3).map((l) => l.text).join('；')}`, report }
      } catch (error) {
        api.log.warn('复盘出错：', error.message)
        return { ok: false, message: error.message }
      } finally {
        busy = false
      }
    }

    // ---------------- 接到聊天里 ----------------
    api.context(({ chat }) => {
      if (!settings().enabled || chat.kind === 'system') return ''
      return growthContext(state, { maxChars: 420 })
    })

    // 她被纠正的当下就记一条，不用等到晚上（只认主人，免得被别人带偏）
    let lastCorrectionAt = 0
    api.on('message', (msg) => {
      if (!settings().enabled || !msg?.text || !api.isOwner(msg.userId)) return false
      const text = String(msg.text).trim()
      if (text.length > 40 || !CORRECTION.test(text)) return false
      if (now() - lastCorrectionAt < 30 * 60_000) return false
      lastCorrectionAt = now()
      state.lessons = mergeLessons(state.lessons, [{ text: `${owner()}纠正过：${text}`, kind: 'behavior', from: 'correction' }], now(), { cap: MAX_LESSONS })
      persist()
      api.log.info(`记下一条纠正：${text.slice(0, 30)}`)
      return false
    })

    // 她想知道就去查：别人问起她不知道的事、或她自己好奇时用
    api.tool(({ chat }) => {
      if (!settings().enabled || chat.kind === 'system') return []
      return defineTool({
        name: 'look_up_topic',
        description: '你想弄明白一件事时，真的去查一下（维基百科，查不到再去 B 站找视频）。遇到别人问你不知道的事、或你自己好奇一个具体东西时用；只填一个名词或短句。',
        properties: { topic: str('要查的东西，比如「鲸鱼怎么睡觉」「台风怎么命名」') },
        required: ['topic'],
        execute: async ({ topic }) => {
          const name = normalizeTopic(topic)
          if (!name) return { ok: false, message: '没说要查什么' }
          const found = await readAbout(name)
          if (!found) return { ok: false, message: `没查到「${name}」的靠谱内容，别硬编` }
          state.interests = pruneInterests(mergeInterests(state.interests, [{ topic: name, weight: 0.3 }], now()))
          persist()
          return { ok: true, message: `${found.source}：\n${found.gist.slice(0, 1200)}\n\n（看完了用你自己的话讲给对方，别贴原文，也别说「根据资料」。）` }
        },
      })
    })

    // 两条具体的说话要求：都是从真实翻车里总结出来的（思考过程漏到聊天里、emoji 堆成串）
    api.rule(() => [
      '只发你要说的话本身：心里盘算该不该说、要不要沉默、哪句最合适，这些一个字都不要打出来。',
      '打字像手机：一条二十来字，emoji 最多一个，别一句话里连缀好几个表情。',
    ])

    api.command({
      name: '成长',
      aliases: ['grown'],
      desc: '看她最近在惦记什么、学到了什么、给自己写了什么：/成长、/成长 逛、/成长 学 [话题]、/成长 复盘、/成长 删 N',
      run: async (arg, msg) => {
        const [action = '看看', ...rest] = String(arg || '').trim().split(/\s+/)
        if (action === '学' || action === 'learn') {
          const r = await learn(rest.join(' '))
          return r.message
        }
        if (action === '逛' || action === 'browse') {
          const r = await learn()
          return r.message
        }
        if (action === '复盘' || action === 'review') {
          const r = await review(dayKey())
          return r.message
        }
        if (action === '删' || action === 'forget') {
          const index = Number(rest[0]) - 1
          if (!Number.isInteger(index) || !state.lessons[index]) return '要删第几条？先发 /成长 看编号'
          const [gone] = state.lessons.splice(index, 1)
          persist()
          return `忘了这条：${gone.text}`
        }
        const interests = topInterests(state.interests, now(), 5).map((item) => item.topic)
        const latest = state.discoveries[0]
        const lines = [
          `惦记的：${interests.join('、') || '还没有'}`,
          latest ? `最近自己逛到的（${latest.source || '自己看的'}）：${latest.gist}${latest.take ? `（${latest.take}）` : ''}` : '最近还没自己出去逛过',
          state.lessons.length ? `给自己的要求：\n${state.lessons.map((l, i) => `${i + 1}. ${l.text}`).join('\n')}` : '还没给自己写过要求',
          state.reviews[0] ? `上一次复盘：${state.reviews[0].day}，${state.reviews[0].count} 句，机械感 ${state.reviews[0].score}` : '',
        ].filter(Boolean)
        return lines.join('\n')
      },
    })

    // 给主动搭话当由头。reserve 先占住一条（不落盘、不标记），等她真说出口 commit 才标记；
    // release 就是这次没说，见闻留着下次再提。
    let reserved = null
    function nextShare(mode = 'reserve') {
      if (!settings().enabled || !settings().shareWithOwner) return ''
      if (mode === 'commit' || mode === 'release') {
        if (!reserved) return ''
        if (mode === 'commit') {
          reserved.sharedAt = now()
          persist()
        }
        reserved = null
        return ''
      }
      if (reserved) return `${reserved.gist}${reserved.take ? `——${reserved.take}` : ''}`
      const picked = pickShare(state.discoveries, { now: now() })
      if (!picked) return ''
      reserved = picked
      return `${picked.gist}${picked.take ? `——${picked.take}` : ''}`
    }

    api.every(60_000, async () => {
      const cfg = api.config()
      if (!cfg.enabled || !settings().enabled) return
      if (api.lazy('needs')?.sleeping?.()) return // 睡着了就不学也不复盘
      const date = new Date()
      const hour = date.getHours()
      const awake = hour >= (cfg.speakUp?.awakeFrom ?? 8) && hour < (cfg.speakUp?.awakeTo ?? 23)
      const everyMs = Math.max(1, Number(settings().learnEveryHours) || 5) * 3_600_000
      if (awake && !busy && now() - (state.lastLearnAt || 0) > everyMs) await learn()
      if (settings().selfReview) {
        // 只比「今天的第几分钟」，这样面板里填 23:40 还是 9:05 都对
        const minute = date.getHours() * 60 + date.getMinutes()
        const match = String(settings().reviewAt || '').match(/^(\d{1,2}):(\d{2})$/)
        const at = match ? Math.min(1439, Number(match[1]) * 60 + Number(match[2])) : 23 * 60 + 40
        if (minute >= at && state.lastReviewDay !== dayKey()) await review(dayKey())
      }
    }, '成长')

    api.route('/growth/state', async () => ({
      ok: true,
      settings: settings(),
      interests: topInterests(state.interests, now(), 12),
      discoveries: state.discoveries.slice(0, 20),
      lessons: state.lessons,
      reviews: state.reviews,
    }))
    api.route('/growth/learn', async (req) => learn(api.core.http.query(req).topic || ''))
    api.route('/growth/review', async () => review(dayKey()))
    api.route('/growth/forget', async (req) => {
      const { id, kind = 'lesson' } = await api.core.http.body(req)
      const list = kind === 'discovery' ? state.discoveries : state.lessons
      const index = list.findIndex((item) => item.id === id)
      if (index < 0) return { ok: false, message: '没找到这条' }
      list.splice(index, 1)
      persist()
      return { ok: true, message: '删掉了' }
    })

    return {
      learn,
      review,
      nextShare,
      state: () => ({ ...state, interests: topInterests(state.interests, now(), 12) }),
    }
  },
}
