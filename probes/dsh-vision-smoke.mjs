/**
 * V13 多模态视觉烟测探针：仅手动以临时 DSH 插件方式加载，不进入默认启动或 CI。
 * 用本地 FFmpeg 生成一张蓝底红块的合成 PNG，经由 DSH attachments.saveImage 传给视觉模型，
 * 验证：1) 宿主 attachments 服务是否就绪；2) 模型是否真正看见图片内容。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDshAgentRunner } from '../src/agent/dsh-agent.ts'

export const name = 'dybot-vision-smoke'
export const inject = ['agents', 'agentLoop', 'llm', 'systemPrompt', 'tools']

export async function apply(ctx) {
  const key = process.env.DEEPSEEK_API_KEY ?? ''
  const safe = (value) => (key ? String(value).replaceAll(key, '[redacted]').slice(0, 400) : String(value).slice(0, 400))
  const provider = process.env.DYBO_AGENT_PROVIDER || 'deepseek-official'
  const model = process.env.DYBO_VISION_MODEL || process.env.DYBO_AGENT_MODEL || 'deepseek-flash'

  let attachments
  if (typeof ctx.inject === 'function') {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000)
      ctx.inject(['attachments'], (child) => {
        attachments = child.attachments
        clearTimeout(timer)
        resolve(undefined)
        return () => {}
      })
    })
  }

  const dir = mkdtempSync(join(tmpdir(), 'dybot-v13-'))
  try {
    const framePath = join(dir, 'v13-probe.png')
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f', 'lavfi',
        '-i', 'color=c=blue:s=320x180:d=0.1',
        '-vf', 'drawbox=x=100:y=40:w=120:h=100:color=red@1:t=fill',
        '-frames:v', '1',
        framePath,
      ],
      { stdio: 'ignore', timeout: 15_000 },
    )
    const pngBase64 = readFileSync(framePath).toString('base64')
    const attachmentsInjected = Boolean(attachments?.saveImage)
    if (!attachmentsInjected) {
      console.log('DYBOT_VISION_RESULT ' + JSON.stringify({
        passed: false,
        attachmentsInjected: false,
        provider,
        model,
        error: 'DSH attachments.saveImage not injected',
      }))
      return
    }

    const runner = createDshAgentRunner(
      {
        agents: {
          create: (options) =>
            ctx.agents.create({
              ...options,
              agentOptions: { ...options.agentOptions, maxTokens: 128, reasoningEffort: 'off' },
            }),
        },
        attachments,
      },
      { provider, model },
    )

    const result = await runner.run({
      sessionKey: 'dybot-v13-vision-probe',
      systemPrompt: '你是一个严格的图像验收助手。只根据图片回答，不要猜测。用简短英文或中文回答图片背景颜色和中间矩形块颜色。',
      userText: '请描述这张图片的背景颜色和中间实心矩形块的颜色。',
      images: [{ mediaType: 'image/png', data: pngBase64 }],
      signal: AbortSignal.timeout(45_000),
    })

    const reply = result.text.trim()
    const sawBlue = /蓝|blue/i.test(reply)
    const sawRed = /红|red/i.test(reply)
    console.log('DYBOT_VISION_RESULT ' + JSON.stringify({
      passed: sawBlue && sawRed,
      attachmentsInjected,
      sawBlue,
      sawRed,
      provider,
      model,
      reply: reply.slice(0, 200),
    }))
  } catch (error) {
    console.log('DYBOT_VISION_RESULT ' + JSON.stringify({
      passed: false,
      attachmentsInjected: Boolean(attachments?.saveImage),
      provider,
      model,
      error: safe(error instanceof Error ? error.message : String(error)),
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
