import { spawn } from 'node:child_process'
import type { Runner } from './frames.ts'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** 可调用 + 额外方法（Runner 是函数类型，所以执行器也必须是函数） */
export type RichRunner = Runner & { run: (argv: string[]) => Promise<RunResult> }

export interface ProcessRunnerOptions {
  command: string
  timeoutMs?: number
  maxStderrBytes?: number
  env?: NodeJS.ProcessEnv
}

/**
 * 真实进程执行器：给 ffmpeg / ffprobe 用。
 * - 不走 shell，参数数组直传，避免注入
 * - 超时强杀返回 124（沿用 coreutils timeout 的习惯）
 * - stderr 截断保存（ffmpeg 日志很吵）
 */
export function createProcessRunner(opts: ProcessRunnerOptions): RichRunner {
  const timeoutMs = opts.timeoutMs ?? 30_000
  const maxStderr = opts.maxStderrBytes ?? 8_000

  const run = (argv: string[]) =>
    new Promise<RunResult>((resolve) => {
      let stdout = ''
      let stderr = ''
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const finish = (code: number) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve({ code, stdout, stderr })
      }

      let child: ReturnType<typeof spawn>
      try {
        child = spawn(opts.command, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: opts.env ?? process.env })
      } catch (e) {
        resolve({ code: 127, stdout: '', stderr: String((e as Error).message) })
        return
      }

      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* 已退出 */
        }
        finish(124)
      }, timeoutMs)
      timer.unref?.()

      child.stdout?.on('data', (d: Buffer) => {
        if (stdout.length < 64_000) stdout += d.toString()
      })
      child.stderr?.on('data', (d: Buffer) => {
        if (stderr.length < maxStderr) stderr += d.toString()
      })
      child.on('error', (e: Error) => {
        stderr += e.message
        finish(127)
      })
      child.on('close', (code: number | null) => finish(code ?? -1))
    })

  const runner = ((argv: string[]) =>
    run(argv).then((r) => ({ code: r.code, stderr: r.stderr }))) as RichRunner
  runner.run = run
  return runner
}

export function createFfmpegRunner(ffmpegPath = 'ffmpeg'): RichRunner {
  return createProcessRunner({ command: ffmpegPath, timeoutMs: 120_000 })
}

export type ProbeRunner = RichRunner & { duration: (input: string) => Promise<number | undefined> }

export function createFfprobeRunner(ffprobePath = 'ffprobe'): ProbeRunner {
  const base = createProcessRunner({ command: ffprobePath, timeoutMs: 20_000 })
  const runner = base as ProbeRunner
  runner.duration = async (input: string) => {
    const r = await base.run(['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input])
    if (r.code !== 0) return undefined
    const v = Number.parseFloat(r.stdout.trim())
    return Number.isFinite(v) ? v : undefined
  }
  return runner
}
