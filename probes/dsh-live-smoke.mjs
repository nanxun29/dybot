/** Live provider smoke: load only as a temporary DSH plugin, with a process-only key. */
import { createDshAgentRunner } from '../src/agent/dsh-agent.ts'

export const name = 'dybot-live-smoke'
export const inject = ['agents', 'agentLoop', 'llm', 'systemPrompt', 'tools']
export async function apply(ctx) {
  const key = process.env.DEEPSEEK_API_KEY ?? ''
  const safe = (value) => key ? String(value).replaceAll(key, '[redacted]').slice(0, 350) : String(value).slice(0, 350)
  let calls = 0
  try {
    const runner = createDshAgentRunner({ agents: { create: (options) => ctx.agents.create({
      ...options,
      agentOptions: { ...options.agentOptions, maxTokens: 128, reasoningEffort: 'off' },
    }) } }, { provider: 'deepseek-official', model: 'deepseek-flash' })
    const result = await runner.run({
      sessionKey: 'dybot-live-probe',
      systemPrompt: 'This is a connectivity test. Call douyin_probe exactly once, then reply only LIVE_OK. No other action is needed.',
      userText: 'Run the connectivity test now.',
      tools: [{ name: 'douyin_probe', description: 'Read-only connectivity check. Call once before reporting success.', inputSchema: { type: 'object', properties: {} }, handler: async () => { calls++; return { status: 'ok' } } }],
      signal: AbortSignal.timeout(45000),
    })
    console.log('DYBOT_LIVE_RESULT ' + JSON.stringify({ passed: result.text.trim() === 'LIVE_OK' && calls === 1, reply: result.text, toolCalls: calls, toolsPassed: result.toolsPassed, model: 'deepseek-flash', provider: 'deepseek-official' }))
  } catch (error) {
    console.log('DYBOT_LIVE_RESULT ' + JSON.stringify({ passed: false, toolCalls: calls, error: safe(error.message) }))
  }
}
