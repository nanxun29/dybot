import { readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { Db } from '../store/db.ts'

/**
 * 把帧组装成 DSH 多模态输入。
 *
 * ⚠️ V13 未验证：`image` 内容块的**确切字段形态**要在真实 DSH 宿主上核对。
 * 这里按最常见的 base64 image block 形态构造，并在 `probeOwnerShape()` 里保留可替换点。
 */
export interface ImageBlock {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string }
}

export interface TextBlock {
  type: 'text'
  text: string
}

export type ContentBlock = TextBlock | ImageBlock

const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
}

export interface BuildContentInput {
  prompt: string
  framePaths: string[]
  maxFrameBytes?: number
  maxFrames?: number
  /** 每帧前面加一个「第 N 秒」说明，保证结论可回溯 */
  labelFrames?: boolean
}

export function buildMultimodalContent(input: BuildContentInput): {
  blocks: ContentBlock[]
  used: string[]
  dropped: Array<{ path: string; reason: string }>
} {
  const blocks: ContentBlock[] = []
  const used: string[] = []
  const dropped: Array<{ path: string; reason: string }> = []
  const maxBytes = input.maxFrameBytes ?? 1_500_000
  const maxFrames = input.maxFrames ?? 4

  blocks.push({ type: 'text', text: input.prompt })

  for (const path of input.framePaths.slice(0, maxFrames)) {
    try {
      const st = statSync(path)
      if (st.size > maxBytes) {
        dropped.push({ path, reason: `too_large:${st.size}` })
        continue
      }
      const media_type = MIME[extname(path).toLowerCase()]
      if (!media_type) {
        dropped.push({ path, reason: 'unsupported_type' })
        continue
      }
      if (input.labelFrames !== false) {
        const m = basename(path).match(/(\d+)/)
        blocks.push({ type: 'text', text: `帧 ${m ? Number(m[1]) : used.length + 1}（按抽帧顺序）：` })
      }
      blocks.push({ type: 'image', source: { type: 'base64', media_type, data: readFileSync(path).toString('base64') } })
      used.push(path)
    } catch (e) {
      dropped.push({ path, reason: (e as Error).message })
    }
  }

  return { blocks, used, dropped }
}

/** 作品理解缓存：三元组（作品 + 媒体版本 + 模型版本）命中才复用 */
export interface VideoCacheEntry {
  workId: string
  mediaVersion: string
  modelVersion: string
  summary: string
  timeline: Array<{ seconds: number; text: string; frameIndex?: number }>
  asr?: string
  ocr?: string
  frames?: string[]
  createdAt: number
}

export function createVideoCache(db: Db) {
  return {
    get(workId: string, mediaVersion: string, modelVersion: string): VideoCacheEntry | undefined {
      const row = db
        .prepare('SELECT * FROM video_cache WHERE work_id = ? AND media_version = ? AND model_version = ?')
        .get(workId, mediaVersion, modelVersion) as Record<string, unknown> | undefined
      if (!row) return undefined
      return {
        workId,
        mediaVersion,
        modelVersion,
        summary: String(row.summary ?? ''),
        timeline: JSON.parse(String(row.timeline_json ?? '[]')) as VideoCacheEntry['timeline'],
        asr: (row.asr as string) ?? undefined,
        ocr: (row.ocr as string) ?? undefined,
        frames: JSON.parse(String(row.frames_json ?? '[]')) as string[],
        createdAt: Number(row.created_at),
      }
    },

    put(entry: VideoCacheEntry): void {
      db.prepare(
        `INSERT INTO video_cache (work_id, media_version, model_version, summary, timeline_json, asr, ocr, frames_json, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(work_id, media_version, model_version) DO UPDATE SET
           summary = excluded.summary, timeline_json = excluded.timeline_json,
           asr = excluded.asr, ocr = excluded.ocr, frames_json = excluded.frames_json,
           created_at = excluded.created_at`,
      ).run(
        entry.workId,
        entry.mediaVersion,
        entry.modelVersion,
        entry.summary,
        JSON.stringify(entry.timeline),
        entry.asr ?? null,
        entry.ocr ?? null,
        JSON.stringify(entry.frames ?? []),
        entry.createdAt,
      )
    },

    invalidate(workId: string): number {
      const res = db.prepare('DELETE FROM video_cache WHERE work_id = ?').run(workId)
      return Number(res.changes ?? 0)
    },
  }
}
