const { useEffect, useState } = React
const { Card, Btn, Row, Empty } = ui

return function PhoneControlPanel({ settings = {}, save, toast, apiBase = '/aurabot/api' }) {
  const [tools, setTools] = useState([])
  const [status, setStatus] = useState(null)
  const [tool, setTool] = useState('')
  const [args, setArgs] = useState('{}')
  const [command, setCommand] = useState('status')
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const [url, setUrl] = useState(settings.bridgeUrl || '')
  const [token, setToken] = useState('')

  async function refresh() {
    const [s, t] = await Promise.all([call('/phone-control/status'), call('/phone-control/tools')])
    setStatus(s); setTools(Array.isArray(t.tools) ? t.tools : [])
    if (!tool && t.tools?.length) setTool(t.tools[0].name)
  }
  useEffect(() => { refresh().catch((e) => setResult(e.message)) }, [])

  async function saveConfig() {
    await save({ bridgeUrl: url.trim(), ...(token ? { token } : {}) })
    setToken('')
    toast('手机控制配置已保存')
  }
  async function run(action) {
    setBusy(true); setResult('')
    try {
      let body
      if (action === 'tool') {
        let parsed
        try { parsed = JSON.parse(args) } catch { throw new Error('工具参数不是有效 JSON') }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('工具参数必须是 JSON 对象')
        body = await call('/phone-control/invoke', { tool, arguments: parsed })
      } else body = await call('/phone-control/command', { command })
      setResult(JSON.stringify(body, null, 2))
      await refresh()
    } catch (error) { setResult(error.message || String(error)) }
    finally { setBusy(false) }
  }

  return h('div', { className: 'ab-grid' },
    h(Card, { title: '安卓手机控制 · 原版仪表盘', desc: '在 Aurabot 独立页内呈现上游监控、Relay App、浏览学习记录、记忆索引、组网和图片管理。' },
      h('iframe', { title: 'Phone Control Dashboard', src: `${apiBase}/phone-control/dashboard`, style: { width: '100%', minHeight: 1000, border: '0', borderRadius: 8 }, loading: 'lazy' })),
    h(Card, { title: '安卓手机控制 · 连接', right: h(Btn, { onClick: () => refresh().catch((e) => setResult(e.message)) }, '刷新状态') },
      h(Row, { label: '连接状态' }, status?.connected ? `已连接 · ${status.toolCount} 项工具` : '未连接'),
      status?.error ? h('div', { className: 'ab-note err' }, String(status.error)) : null,
      h(Row, { label: 'AstrBot 地址' }, h('input', { className: 'ab-input', value: url, placeholder: 'https://astrbot.example', onChange: (e) => setUrl(e.target.value) })),
      h(Row, { label: 'Bridge Token', hint: '留空表示保留已保存的令牌' }, h('input', { className: 'ab-input', type: 'password', autoComplete: 'new-password', value: token, onChange: (e) => setToken(e.target.value) })),
      h(Btn, { onClick: saveConfig }, '保存连接设置')),
    h(Card, { title: '手机工具', desc: '列出上游 Phone Control 实际提供的工具和参数；功能执行仍由上游手机控制插件完成。' },
      tools.length ? h('div', null,
        h('select', { className: 'ab-input', value: tool, onChange: (e) => { setTool(e.target.value); setArgs('{}') } }, tools.map((item) => h('option', { key: item.name, value: item.name }, item.name))),
        (() => { const item = tools.find((x) => x.name === tool); return item ? h('div', null,
          h('p', { className: 'ab-small ab-muted' }, item.description || ''),
          h('pre', { className: 'ab-note', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, JSON.stringify(item.parameters, null, 2))) : null })(),
        h('textarea', { className: 'ab-textarea', value: args, onChange: (e) => setArgs(e.target.value), rows: 6, spellCheck: false }),
        h(Btn, { disabled: busy || !status?.connected, onClick: () => run('tool') }, busy ? '执行中…' : '执行工具'))
        : h(Empty, { text: '暂时没有工具清单；检查 Bridge 地址、令牌和上游插件状态。' })),
    h(Card, { title: '原版 /phone 命令' },
      h('input', { className: 'ab-input', value: command, onChange: (e) => setCommand(e.target.value), placeholder: 'help / status / browse / task / network …' }),
      h(Btn, { disabled: busy || !status?.connected, onClick: () => run('command') }, '执行命令')),
    result ? h(Card, { title: '执行结果' }, h('pre', { className: 'ab-note', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, result)) : null)
}
