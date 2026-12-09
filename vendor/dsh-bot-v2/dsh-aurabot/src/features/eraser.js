// 出站橡皮擦：发出去之前，把她身上那股「AI 味」擦掉。
//
// 社区里被验证最有效的两刀（dafeiyu-astrbot 的 face_convert 插件）：
//   1) meta 口癖句：把「作为AI」「根据提示词」「希望对你有所帮助」这类自我说明整句丢掉；
//   2) 回声腔：把「隐约听见你说…」「好像看到…」这种假装有感官的句子丢掉。
// 但「没看清」「听不到」是真的能力边界，必须留下——擦掉它等于让她开始编。

/** 整句丢掉：自我说明、免责、客服腔。 */
const META = /(作为(一个)?(AI|人工智能|语言模型)|根据(系统|提示词|设定)|我的(系统)?(设定|人设)里|提示词(里|中)说|系统(规定|要求)我|以下是(我的)?(回复|回答)|希望(能|对你|可以)(有所)?帮助|很高兴(能)?(为你|为你解答|回答)|如有(其他)?(问题|需要)[^。！？\n]{0,6}(随时|欢迎))/i

/** 整句丢掉：假装有感官/记忆的回声腔。 */
const ECHO = /(隐约|仿佛|好像|似乎)\s*(听见|听到|看到|看见|闻到|记起)[^。！？\n]{0,14}(说|讲|提到|声音|画面)/

/** 这些内容是真的能力边界，句子里有它们就不能整句丢。 */
const KEEP = /(没看清|看不清|没听清|听不清|看不到|没法看|不确定|不清楚|没拿到|没有(这张|那个)?(图|截图))/ 

/** 一句话里有没有该擦的东西。 */
export function isAiSmell(sentence) {
  const s = String(sentence || '')
  if (!s.trim() || KEEP.test(s)) return false
  return META.test(s) || ECHO.test(s)
}

/**
 * 擦一轮回复里的 AI 味。按句判断，宁可少擦也不误删内容；
 * 擦完什么都不剩就返回空串（上层会当成这轮没话说）。
 */
export function scrubOutbound(text) {
  const raw = String(text || '')
  if (!raw.trim()) return ''
  // 代码块、链接原样保留，别把要用的东西擦坏
  const keep = []
  const safe = raw.replace(/```[\s\S]*?```|`[^`\n]+`|https?:\/\/\S+/g, (m) => {
    keep.push(m)
    return `\u0000${keep.length - 1}\u0000`
  })
  // 保留原有换行/气泡分隔：按行拆，行内再按句拆
  const lines = safe.split('\n').map((line) => {
    const parts = line.split(/(?<=[。！？!?~…])/).map((s) => s.trim()).filter(Boolean)
    return parts.filter((s) => !isAiSmell(s)).join('')
  })
  const out = lines.join('\n').replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)] ?? '')
  return out.replace(/\n{3,}/g, '\n\n').trim()
}
