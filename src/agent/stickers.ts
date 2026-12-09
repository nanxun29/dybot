import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 抖音表情包库（对齐 AuraBot vendor/dsh-bot-v2/dsh-aurabot/src/features/stickers.js）。
 *
 * 严格边界：
 * - 只收藏明确判定为表情包（`kind === 'emoji'`）的媒体，绝不把普通照片收进表情库；
 * - 尺寸与体积兜底 + MD5 去重 + 每小时收录上限；
 * - 发送时优先使用平台原生 `stickerMeta`（`send_sticker`），否则用本地图走 `send_image(gif=...)`；
 * - 只有表情包库中的条目允许通过 `<sticker:标签>` 自主触发发送。
 */
export const DEFAULT_STICKER_TAGS = ['开心', '卖萌', '生气', '委屈', '无语', '嘲讽', '疑惑', '早晚安']

export interface StickerItem {
  md5: string
  file: string
  mime: string
  name: string
  tags: string[]
  /** AI 识图或人工补充的简短语义说明（画面内容、图上文字、梗含义与适用语境） */
  desc?: string
  from: string
  at: number
  width: number
  height: number
  bytes: number
  uses: number
  lastUsed?: number
  stickerMeta?: Record<string, unknown>
}

interface StickerLibraryFile {
  items: StickerItem[]
}

export function detectImageMime(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return 'application/octet-stream'
}

export function readImageSize(buf: Buffer): { width: number; height: number } {
  try {
    if (buf.length < 24) return { width: 0, height: 0 }
    if (buf[0] === 0x89 && buf[1] === 0x50) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    if (buf[0] === 0x47 && buf[1] === 0x49) return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57) {
      const chunk = buf.subarray(12, 16).toString('ascii')
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      if (chunk === 'VP8L') {
        const b = buf.readUInt32LE(21)
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }
      }
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i += 1
          continue
        }
        const marker = buf[i + 1]
        const len = buf.readUInt16BE(i + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
        }
        i += 2 + len
      }
    }
  } catch {
    /* ignore */
  }
  return { width: 0, height: 0 }
}

export function isStickerSizeOk(info: { width: number; height: number; bytes: number }): boolean {
  // 抖音收藏动图 GIF 常见 2–5MB，放宽体积上限至 8MB，同时用尺寸/比例继续挡掉普通大图照片
  if (!(info.bytes > 0) || info.bytes > 8 * 1024 * 1024) return false
  if (!(info.width > 0) || !(info.height > 0)) return true
  if (info.width > 800 || info.height > 800) return false
  const ratio = info.width / info.height
  return ratio >= 0.5 && ratio <= 2.0
}

const TAG_KEYWORDS: Array<[string, RegExp]> = [
  ['开心', /开心|哈哈|笑|喜|乐|棒|赞|牛|厉害|好耶|嘻/],
  ['卖萌', /萌|可爱|贴贴|抱抱|比心|猫|狗|乖|撒娇|呜哇/],
  ['生气', /生气|气死|怒|火大|滚|揍|敲|刀|烦/],
  ['委屈', /委屈|哭|呜|泪|难过|惨|心碎|可怜/],
  ['无语', /无语|汗|裂开|离谱|黑脸|白眼|沉默|麻了|救命/],
  ['嘲讽', /嘲讽|狗头|滑稽|笑死|就这|确实|懂了/],
  ['疑惑', /疑惑|问号|啥|啊这|懵|不懂|黑人问号|\?|？/],
  ['早晚安', /早安|晚安|早上好|晚上好|下午好|午安|早好|晚好|嗨|你好|哈喽|hi|hello|拜拜|再见|睡/i],
]

/** 根据表情原名与附带文字做即时初始推断（后续由 AI 识图异步覆盖为精准标签与语义描述） */
export function inferStickerTags(name?: string, contextText?: string): string[] {
  const combined = `${name ?? ''} ${contextText ?? ''}`.trim()
  const tags: string[] = []
  if (combined) {
    for (const [tag, re] of TAG_KEYWORDS) {
      if (re.test(combined) && !tags.includes(tag)) tags.push(tag)
      if (tags.length >= 3) break
    }
  }
  return tags
}

/** 从 AI 识图返回文本中提取 { tags, desc, name? } JSON */
export function parseStickerVisionResult(raw: string): { tags: string[]; desc?: string; name?: string } | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const jsonMatch = text.match(/\{[\s\S]*\}/)
  if (!jsonMatch) return null
  try {
    const parsed = JSON.parse(jsonMatch[0]) as { tags?: unknown; desc?: unknown; name?: unknown }
    const tags = Array.isArray(parsed.tags)
      ? parsed.tags
          .map((t) => String(t ?? '').trim().slice(0, 12))
          .filter(Boolean)
          .slice(0, 4)
      : []
    const desc = typeof parsed.desc === 'string' ? parsed.desc.trim().slice(0, 80) : undefined
    const name = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 16) : undefined
    if (!tags.length && !desc) return null
    return { tags, desc: desc || undefined, name: name || undefined }
  } catch {
    return null
  }
}

/** 为提示词构建表情包库精简目录（只列出库里真实存在的表情及其含义，不硬塞不存在的示例） */
export function buildStickerCatalogText(items: StickerItem[], maxItems = 40): string {
  if (!items.length) return ''
  return items
    .slice(0, maxItems)
    .map((it) => {
      const tagStr = it.tags?.length ? it.tags.join('/') : '未分类'
      const label = it.name && it.name !== '表情' ? it.name : ''
      const head = label && !it.tags?.includes(label) ? `[${tagStr}] ${label}` : `[${tagStr}]`
      return it.desc ? `- ${head}：${it.desc}` : `- ${head}`
    })
    .join('\n')
}

export function matchSticker(items: StickerItem[], query: string): StickerItem | null {
  const q = String(query || '').trim()
  if (!q || !items.length) return null
  const scored: Array<{ item: StickerItem; score: number }> = []
  for (const it of items) {
    const primary = [it.name || '', ...(it.tags || [])]
    let score = 0
    for (const h of primary) {
      if (!h) continue
      if (h === q) score = Math.max(score, 10)
      else if (h.includes(q) || q.includes(h)) score = Math.max(score, 6)
      else {
        const common = [...q].filter((c) => h.includes(c)).length
        if (common >= 2) score = Math.max(score, (common / Math.max(q.length, 1)) * 4)
      }
    }
    if (it.desc) {
      if (q.length >= 2 && it.desc.includes(q)) score = Math.max(score, 5)
      else {
        const common = [...new Set([...q])].filter((c) => c.trim() && it.desc!.includes(c)).length
        if (common >= 2) score = Math.max(score, (common / Math.max(q.length, 1)) * 3.5)
      }
    }
    if (score >= 1.5) scored.push({ item: it, score })
  }
  if (!scored.length) return null
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.item.uses || 0) - (b.item.uses || 0) ||
      (a.item.lastUsed || 0) - (b.item.lastUsed || 0),
  )
  return scored[0]?.item ?? null
}

export function pickStickerForReply(items: StickerItem[], replyText: string): StickerItem | null {
  if (!items.length) return null
  const words = [...DEFAULT_STICKER_TAGS, ...items.flatMap((i) => i.tags || [])]
  for (const w of words) {
    if (w && replyText.includes(w)) {
      const m = matchSticker(items, w)
      if (m) return m
    }
  }
  return items[Math.floor(Math.random() * items.length)] ?? null
}

function extOf(mime: string): string {
  if (mime === 'image/png') return 'png'
  if (mime === 'image/gif') return 'gif'
  if (mime === 'image/webp') return 'webp'
  return 'jpg'
}

export interface StickerStoreOptions {
  dir: string
  maxItems?: number
  maxPerHour?: number
  now?: () => number
}

export function createStickerStore(opts: StickerStoreOptions) {
  const dir = opts.dir
  const maxItems = opts.maxItems ?? 120
  const maxPerHour = opts.maxPerHour ?? 12
  const now = opts.now ?? (() => Date.now())
  const indexPath = join(dir, 'index.json')
  const recentCollected: number[] = []

  const load = (): StickerLibraryFile => {
    try {
      if (!existsSync(indexPath)) return { items: [] }
      const raw = JSON.parse(readFileSync(indexPath, 'utf8')) as Partial<StickerLibraryFile>
      return { items: Array.isArray(raw.items) ? raw.items : [] }
    } catch {
      return { items: [] }
    }
  }

  const save = (lib: StickerLibraryFile) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(indexPath, JSON.stringify(lib, null, 2), 'utf8')
  }

  const trim = (lib: StickerLibraryFile) => {
    while (lib.items.length > maxItems) {
      const pool = lib.items.filter((i) => i.from !== 'manual' && i.from !== 'panel')
      const victim = pool.sort((a, b) => (a.uses || 0) - (b.uses || 0) || (a.lastUsed || a.at) - (b.lastUsed || b.at))[0]
      if (!victim) break
      lib.items = lib.items.filter((i) => i.md5 !== victim.md5)
      try {
        unlinkSync(join(dir, victim.file))
      } catch {
        /* ignore */
      }
    }
  }

  return {
    list(): StickerItem[] {
      return load().items
    },

    match(query: string): StickerItem | null {
      return matchSticker(load().items, query)
    },

    pickForReply(replyText: string): StickerItem | null {
      return pickStickerForReply(load().items, replyText)
    },

    collect(input: {
      data: Buffer
      name?: string
      tags?: string[]
      desc?: string
      from: string
      stickerMeta?: Record<string, unknown>
      bypassLimits?: boolean
    }): { ok: boolean; item?: StickerItem; reason?: string } {
      const mime = detectImageMime(input.data)
      if (!mime.startsWith('image/')) return { ok: false, reason: 'not_an_image' }
      const { width, height } = readImageSize(input.data)
      if (!input.bypassLimits) {
        if (!isStickerSizeOk({ width, height, bytes: input.data.length })) {
          return { ok: false, reason: `size_not_sticker:${width}x${height}` }
        }
        const ts = now()
        while (recentCollected.length && ts - recentCollected[0] > 3600_000) recentCollected.shift()
        if (recentCollected.length >= maxPerHour) return { ok: false, reason: 'hourly_collect_limit' }
        recentCollected.push(ts)
      }
      const md5 = createHash('md5').update(input.data).digest('hex')
      const lib = load()
      const existing = lib.items.find((i) => i.md5 === md5)
      if (existing) {
        if (input.stickerMeta && !existing.stickerMeta) {
          existing.stickerMeta = input.stickerMeta
          save(lib)
        }
        return { ok: true, item: existing, reason: 'already_exists' }
      }
      mkdirSync(dir, { recursive: true })
      const file = `${input.from === 'manual' ? 'manual' : 'collected'}-${md5}.${extOf(mime)}`
      writeFileSync(join(dir, file), input.data)
      const item: StickerItem = {
        md5,
        file,
        mime,
        name: String(input.name || '表情').trim().slice(0, 16) || '表情',
        tags: (input.tags ?? []).filter(Boolean).slice(0, 4),
        ...(input.desc ? { desc: String(input.desc).trim().slice(0, 80) } : {}),
        from: input.from,
        at: now(),
        width,
        height,
        bytes: input.data.length,
        uses: 0,
        ...(input.stickerMeta ? { stickerMeta: input.stickerMeta } : {}),
      }
      lib.items.push(item)
      trim(lib)
      save(lib)
      return { ok: true, item }
    },

    updateMeta(md5: string, patch: { name?: string; tags?: string[]; desc?: string }): StickerItem | undefined {
      const lib = load()
      const hit = lib.items.find((i) => i.md5 === md5)
      if (!hit) return undefined
      if (patch.name !== undefined) hit.name = String(patch.name).trim().slice(0, 16) || hit.name
      if (patch.tags !== undefined) hit.tags = patch.tags.filter(Boolean).slice(0, 4)
      if (patch.desc !== undefined) {
        const cleanDesc = String(patch.desc).trim().slice(0, 80)
        if (cleanDesc) hit.desc = cleanDesc
        else delete hit.desc
      }
      save(lib)
      return hit
    },

    markUsed(md5: string): void {
      const lib = load()
      const hit = lib.items.find((i) => i.md5 === md5)
      if (!hit) return
      hit.uses = (hit.uses || 0) + 1
      hit.lastUsed = now()
      save(lib)
    },

    remove(md5: string): boolean {
      const lib = load()
      const hit = lib.items.find((i) => i.md5 === md5)
      if (!hit) return false
      lib.items = lib.items.filter((i) => i.md5 !== md5)
      try {
        unlinkSync(join(dir, hit.file))
      } catch {
        /* ignore */
      }
      save(lib)
      return true
    },

    readBase64(item: StickerItem): string | undefined {
      const p = join(dir, item.file)
      if (!existsSync(p)) return undefined
      return readFileSync(p).toString('base64')
    },
  }
}

export type StickerStore = ReturnType<typeof createStickerStore>
