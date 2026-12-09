import { readdirSync, statSync, unlinkSync } from 'node:fs'

/**
 * 抽帧计划（P3 基础）。
 * 只负责「算出该跑什么命令」和「解析出帧与时间的对应」，
 * 真正执行交给注入的 runner —— 这样没有 ffmpeg 的机器也能跑单测。
 */
export interface FramePlanInput {
  input: string
  outputPattern: string
  durationSeconds: number
  fps?: number
  count?: number
  maxEdge?: number
  /** 指定时间点单帧 */
  atSeconds?: number
}

export interface FramePlan {
  args: string[]
  /** 预计产出帧数 */
  expected: number
  /** 每个帧序号对应的时间（秒） */
  times: number[]
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function planExtraction(input: FramePlanInput): FramePlan {
  const maxEdge = Math.round(clamp(input.maxEdge ?? 1024, 256, 2048))
  const duration = Number.isFinite(input.durationSeconds) ? Math.max(0, input.durationSeconds) : 0

  if (input.atSeconds !== undefined) {
    const t = clamp(input.atSeconds, 0, Math.max(0, duration - 0.05))
    return {
      args: [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        t.toFixed(3),
        '-i',
        input.input,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${maxEdge},iw)':-2`,
        '-q:v',
        '3',
        '-y',
        input.outputPattern,
      ],
      expected: 1,
      times: [t],
    }
  }

  const fps = clamp(input.fps ?? 1, 0.1, 5)
  const byDuration = Math.max(1, Math.floor(duration * fps) || 1)
  const expected = Math.round(clamp(input.count ?? byDuration, 1, 40))
  const step = duration > 0 ? duration / expected : 1 / fps

  return {
    args: [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      input.input,
      '-vf',
      `fps=${expected}/${duration > 0 ? duration.toFixed(3) : '1'},scale='min(${maxEdge},iw)':-2`,
      '-q:v',
      '3',
      '-y',
      input.outputPattern,
    ],
    expected,
    times: Array.from({ length: expected }, (_, i) => Number((i * step).toFixed(3))),
  }
}

export type Runner = (argv: string[]) => Promise<{ code: number; stderr?: string }>

export interface ExtractedFrame {
  index: number
  seconds: number
  path: string
}

/** 把 %04d 之类的占位符填成真实序号 */
export function fillPattern(pattern: string, index: number): string {
  return pattern.replace(/%0(\d)d/, (_m, w: string) => String(index + 1).padStart(Number(w), '0'))
}

export async function extractFrames(
  runner: Runner,
  plan: FramePlan,
  pattern: string,
): Promise<{ frames: ExtractedFrame[]; code: number; stderr?: string }> {
  const { code, stderr } = await runner(plan.args)
  if (code !== 0) return { frames: [], code, stderr }
  const frames = plan.times.map((seconds, index) => ({ index, seconds, path: fillPattern(pattern, index) }))
  return { frames, code, stderr }
}

/**
 * 按**指定时间点**逐帧取图：每个时间点单独跑一次 `-ss`（关键帧精确 seek）。
 * 之前是「按数量抽帧再把时间戳改成指定值」，那是伪造时间戳，已废弃。
 */
export async function extractFramesAt(
  runner: Runner,
  input: { source: string; times: number[]; dir: string; maxEdge?: number; namePrefix?: string },
): Promise<{ frames: ExtractedFrame[]; failures: Array<{ seconds: number; code: number; stderr?: string }> }> {
  const frames: ExtractedFrame[] = []
  const failures: Array<{ seconds: number; code: number; stderr?: string }> = []
  const prefix = input.namePrefix ?? 'f'

  for (const [index, seconds] of input.times.entries()) {
    const out = `${input.dir}/${prefix}_${String(index + 1).padStart(4, '0')}_${Math.round(seconds * 1000)}.jpg`
    const plan = planExtraction({
      input: input.source,
      outputPattern: out,
      durationSeconds: Number.MAX_SAFE_INTEGER,
      atSeconds: seconds,
      maxEdge: input.maxEdge,
    })
    const r = await runner(plan.args)
    if (r.code !== 0) {
      failures.push({ seconds, code: r.code, stderr: r.stderr })
      continue
    }
    frames.push({ index, seconds, path: out })
  }
  return { frames, failures }
}

/** 时长探测命令（ffprobe） */
export function planProbe(input: string): string[] {
  return [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    input,
  ]
}

export function parseDuration(stdout: string): number | undefined {
  const v = Number.parseFloat(stdout.trim())
  return Number.isFinite(v) && v >= 0 ? v : undefined
}


/**
 * 清理过期帧文件。抽帧会持续写盘，不清理迟早把磁盘吃满。
 * 只删 `dir` 下我们命名的图片，不递归、不碰别的东西。
 */
export function cleanupFrames(dir: string, olderThanMs = 86_400_000, now = Date.now()): number {
  let removed = 0
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of entries) {
    if (!/\.(jpg|jpeg|png|webp|mp3|m4a)$/i.test(name)) continue
    const full = `${dir}/${name}`
    try {
      const st = statSync(full)
      if (!st.isFile()) continue
      if (now - st.mtimeMs < olderThanMs) continue
      unlinkSync(full)
      removed += 1
    } catch {
      /* 单个文件失败不影响其余 */
    }
  }
  return removed
}
