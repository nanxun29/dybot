// 工具的写法。具体的工具都在各个模块里（src/modules/*），按会话注册（agent.ctx.tools.register），只出现在 Aurabot 的会话里。
// 工具定义一旦确定尽量别改：改一次，DeepSeek 的前缀缓存就失效一次。

/**
 * 和 @deepseek-ai/dsh-tools 的 defineTool 产物同形：parameters / output.schema 是 JSON Schema。
 * render 可选：默认渲染 message/result/content/tools/sent，接受文字与有界 image 内容块。
 */
const jsonText = (value) => {
  try { return JSON.stringify(value, null, 2) } catch { return '[结果不可展示]' }
}

function contentBlock(item) {
  if (!item || typeof item !== 'object') return null
  if (item.type === 'text' && typeof item.text === 'string') return { type: 'text', text: item.text }
  if (item.type !== 'image') return null
  const mediaType = String(item.mediaType || item.mimeType || '')
  if (!/^image\/[a-z0-9.+-]{1,64}$/i.test(mediaType)) return null
  let bytes
  if (item.data instanceof Uint8Array) bytes = item.data
  else if (typeof item.data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(item.data) && item.data.length <= 2_000_000) bytes = Buffer.from(item.data, 'base64')
  else if (item.data?.encoding === 'base64' && typeof item.data.data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(item.data.data) && item.data.data.length <= 2_000_000) bytes = Buffer.from(item.data.data, 'base64')
  if (!bytes?.length || bytes.length > 1_500_000) return null
  return { type: 'image', data: Uint8Array.from(bytes), mediaType }
}

function defaultRender(_args, value) {
  if (value?.ok === false) return [{ type: 'text', text: '✗ ' + (value.message || '没成功') }]
  const blocks = []
  if (typeof value?.message === 'string' && value.message) blocks.push({ type: 'text', text: value.message })
  const result = value?.result
  const content = Array.isArray(result) ? result : result?.content ?? value?.content
  if (Array.isArray(content)) {
    for (const item of content) {
      const block = contentBlock(item)
      if (block) blocks.push(block)
    }
  } else if (typeof result === 'string' && result) blocks.push({ type: 'text', text: result })
  else if (result !== undefined && result !== null) blocks.push({ type: 'text', text: jsonText(result) })
  if (Array.isArray(value?.tools)) blocks.push({ type: 'text', text: jsonText(value.tools) })
  if (Array.isArray(value?.sent)) {
    for (const item of value.sent) {
      if (typeof item === 'string') blocks.push({ type: 'text', text: item })
      else {
        const block = contentBlock(item)
        if (block) blocks.push(block)
        else if (typeof item?.text === 'string') blocks.push({ type: 'text', text: item.text })
      }
    }
  }
  if (value?.transport && Object.values(value.transport).includes('unsupported')) blocks.push({ type: 'text', text: '附件传输状态：当前协议不支持此附件传输。' })
  return blocks.length ? blocks : [{ type: 'text', text: '✓' }]
}

export function defineTool({ name, description, properties = {}, required = [], execute, render }) {
  const parameters = { type: 'object', properties, required, additionalProperties: false }
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: render || defaultRender,
    },
    async execute(args, exec) {
      try {
        const r = await execute(args || {}, exec)
        return JSON.parse(JSON.stringify(r ?? { ok: true }))
      } catch (error) {
        return { ok: false, message: String(error && error.message ? error.message : error) }
      }
    },
  }
}

export const str = (description) => ({ type: 'string', description })
export const int = (description) => ({ type: 'integer', description })
export const bool = (description) => ({ type: 'boolean', description })
