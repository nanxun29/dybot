import { readFileSync } from 'node:fs'
import type { Runner } from './frames.ts'

/**
 * 音频提取与转写。
 *
 * 诚实边界：本项目**不自带 ASR 模型**。这里只做两件事：
 * 1. 用 ffmpeg 把音轨抽成 16k 单声道 wav（这一步是确定性的）；
 * 2. 如果宿主注入了转写函数（DSH 语音能力 / 外部服务），就调用它。
 *
 * 没有转写函数时返回 `available: false` 和明确原因——上层据此在提示里写
 * 「听不到音频」，而不是让模型猜。
 */
export interface TranscribeFn {
  (input: { audioPath: string; mimeType: string }): Promise<string>
}

export interface AudioDeps {
  runner: Runner
  transcribe?: TranscribeFn
  workDir: string
}

export interface AudioResult {
  available: boolean
  text?: string
  audioPath?: string
  reason?: string
}

export function planAudioExtraction(input: { source: string; output: string; maxSeconds?: number }): { args: string[] } {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', input.source]
  if (typeof input.maxSeconds === 'number' && Number.isFinite(input.maxSeconds) && input.maxSeconds > 0) {
    args.push('-t', String(Math.round(input.maxSeconds)))
  }
  args.push('-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', input.output)
  return { args }
}

export async function extractAudio(
  deps: AudioDeps,
  input: { source: string; name: string },
): Promise<AudioResult> {
  const audioPath = `${deps.workDir}/${input.name}.wav`
  const plan = planAudioExtraction({ source: input.source, output: audioPath })
  const res = await deps.runner(plan.args)
  if (res.code !== 0) {
    return { available: false, reason: `ffmpeg 抽音轨失败（code=${res.code}）：${res.stderr ?? ''}`.slice(0, 300) }
  }
  if (!deps.transcribe) {
    // 音轨有了，但没人能转写。别假装听懂。
    return { available: false, audioPath, reason: '未配置 ASR 提供方（宿主未注入语音转写能力）' }
  }
  try {
    const text = await deps.transcribe({ audioPath, mimeType: 'audio/wav' })
    return { available: true, text, audioPath }
  } catch (e) {
    return { available: false, audioPath, reason: `转写失败：${(e as Error).message}` }
  }
}

/** 提示词里用的音频段落：听不到就说听不到 */
export function audioSection(result: AudioResult): string {
  if (result.available && result.text) {
    return `\n\n## 语音转写（来自实际音轨）\n${result.text.slice(0, 4000)}`
  }
  return `\n\n## 语音\n本次没有可用的语音转写（${result.reason ?? '未知原因'}），不要引用"音频里说的内容"。`
}

export interface DshSpeechToTextLike {
  resolve?: (input: { audio: Uint8Array }) => unknown
  transcribe?: (spec: unknown, signal?: AbortSignal) => Promise<string | { text?: string; transcript?: string }>
  snapshot?: () => { selection?: { providerId?: string }; providers?: Array<{ id?: string; preparation?: { phase?: string } }> }
  prepare?: (providerId: string) => unknown
}

/**
 * 对齐 AuraBot（hub.js:868）：直接接入 DSH 原生内置的 `speechToText`（SenseVoice）转写能力。
 * 若宿主未开启语音识别，返回 undefined（上层如实标注无法听清，绝不编造）。
 */
export function createDshSpeechTranscriber(
  getStt: () => DshSpeechToTextLike | undefined,
): TranscribeFn {
  return async ({ audioPath }) => {
    const stt = getStt()
    if (!stt || typeof stt.resolve !== 'function' || typeof stt.transcribe !== 'function') {
      throw new Error('DSH 语音识别服务未开启')
    }
    const snap = typeof stt.snapshot === 'function' ? stt.snapshot() : undefined
    const pid = snap?.selection?.providerId
    const prov = pid ? snap?.providers?.find((p) => p.id === pid) : undefined
    if (prov?.preparation?.phase && !['ready', 'standby', 'waking'].includes(prov.preparation.phase)) {
      try {
        if (pid) stt.prepare?.(pid)
      } catch {
        /* ignore */
      }
      throw new Error(`DSH 语音识别模型准备中（${prov.preparation.phase}）`)
    }
    const wav = readFileSync(audioPath)
    const spec = stt.resolve({ audio: new Uint8Array(wav) })
    const out = await stt.transcribe(spec, AbortSignal.timeout(45_000))
    const text = typeof out === 'string' ? out : (out?.text ?? out?.transcript ?? '')
    return String(text).trim()
  }
}
