// Aurabot panel 函数体：复用宿主 React、组件与模块路由，不另建配置表单。
const { useState, useEffect, useRef } = React
const { Card, Btn, Row, Empty } = ui
const date = (value) => {
  if (!value) return '尚无记录'
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? '时间未知' : d.toLocaleString('zh-CN')
}
const textStyle = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '8px 0' }

return function TiebaTonePanel({ toast, settings = {}, save, apiBase = '/aurabot/api' }) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [qr, setQr] = useState(null)
  const [qrMessage, setQrMessage] = useState('')
  const [qrImageFailed, setQrImageFailed] = useState(false)
  const [confirm, setConfirm] = useState('')
  const [models, setModels] = useState([])
  const [modelError, setModelError] = useState('')
  const [form, setForm] = useState(settings)
  const [model, setModel] = useState(settings.learningModel || '')
  const settingsKey = JSON.stringify(settings)
  useEffect(() => { setForm(settings) }, [settingsKey])
  useEffect(() => { setModel(settings.learningModel || '') }, [settings.learningModel])
  const alive = useRef(false)
  const locked = useRef(false)
  const qrGeneration = useRef(0)
  const qrSession = useRef('')
  const bdussInput = useRef(null)

  async function refresh() {
    const result = await call('/tieba-tone/status')
    if (!result || result.ok !== true) throw new Error('状态读取失败，请稍后重试')
    if (alive.current) { setStatus(result); setError('') }
    return result
  }

  useEffect(() => {
    alive.current = true
    let timer, disposed = false
    const load = async () => {
      try { await refresh() }
      catch { if (alive.current) setError('状态读取失败，请检查扩展是否运行，然后刷新重试。') }
      if (!disposed && alive.current) timer = setTimeout(load, 5000)
    }
    load()
    call('/tieba-tone/models').then((result) => {
      if (!alive.current) return
      if (!result?.ok || !Array.isArray(result.list)) throw new Error('Invalid models')
      setModels(result.list.filter((item) => typeof item?.provider === 'string' && typeof item?.model === 'string'))
    }).catch(() => { if (alive.current) setModelError('模型列表读取失败，重新进入面板可重试；仍可使用已保存模型。') })
    return () => {
      disposed = true
      alive.current = false
      qrGeneration.current++
      cancelSession(qrSession.current)
      qrSession.current = ''
      clearTimeout(timer)
      if (bdussInput.current) bdussInput.current.value = ''
    }
  }, [])

  async function cancelSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return
    try { await call('/tieba-tone/login/cancel', { sessionId }) } catch {}
  }

  function cancelQr(message = '', notifyServer = true) {
    qrGeneration.current++
    const sessionId = qrSession.current
    qrSession.current = ''
    if (notifyServer) cancelSession(sessionId)
    setQr(null)
    setQrImageFailed(false)
    setQrMessage(message)
  }

  useEffect(() => {
    if (!qr) return
    let disposed = false, timer
    const generation = qrGeneration.current
    const current = () => !disposed && alive.current && generation === qrGeneration.current
    const poll = async () => {
      if (!current()) return
      if (Date.now() >= qr.expiresAt) { cancelQr('二维码已过期，请重新获取。'); return }
      try {
        const result = await call('/tieba-tone/login/poll', { sessionId: qr.sessionId })
        if (!current()) return
        if (!result || !result.ok || !['waiting', 'scanned', 'success', 'expired', 'error'].includes(result.status)) {
          cancelQr('扫码登录失败，请重新获取二维码。'); return
        }
        if (result.status === 'success') {
          cancelQr('登录成功', false)
          try { await refresh() } catch { if (alive.current) setError('登录完成，请刷新账号状态。') }
          return
        }
        if (result.status === 'expired' || result.status === 'error') {
          cancelQr(result.status === 'expired' ? '二维码已过期，请重新获取。' : '扫码登录失败，请重试。', result.status !== 'expired')
          return
        }
        setQrMessage(result.status === 'scanned' ? '已扫码，请在手机上确认登录。' : '等待百度 App 扫码…')
        timer = setTimeout(poll, 2000)
      } catch { if (current()) cancelQr('登录状态检查失败，请重新获取二维码。') }
    }
    timer = setTimeout(poll, 2000)
    return () => { disposed = true; clearTimeout(timer) }
  }, [qr])

  async function act(name, action) {
    if (locked.current) return
    locked.current = true
    setBusy(name)
    setConfirm('')
    try { await action() }
    catch { if (alive.current) toast('操作失败，请稍后重试；详情可查看运行日志。') }
    finally { locked.current = false; if (alive.current) setBusy('') }
  }

  async function post(path, message, body = {}) {
    const result = await call('/tieba-tone/' + path, body)
    if (!alive.current) return
    if (!result || result.ok !== true) { toast('操作未完成，请检查配置或运行日志。'); return }
    toast(message)
    try { await refresh() } catch { if (alive.current) setError('操作已完成，状态刷新失败，请重试。') }
  }

  async function startQr() {
    cancelQr()
    const generation = qrGeneration.current
    const result = await call('/tieba-tone/login/qr', {})
    if (!alive.current || generation !== qrGeneration.current) { cancelSession(result?.sessionId); return }
    // 与后端使用同一百度二维码/CDN 白名单，不接受任意子域和自定义端口。
    let url
    try {
      url = new URL(result?.imgurl)
      if (!result.ok || typeof result.sessionId !== 'string' || !result.sessionId ||
          url.protocol !== 'https:' || url.username || url.password || url.port ||
          !['passport.baidu.com', 'passport.bdimg.com', 'ss0.bdstatic.com', 'ss1.bdstatic.com', 'ss2.bdstatic.com'].includes(url.hostname) ||
          !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now()) throw new Error('Invalid QR response')
    } catch (error) { cancelSession(result?.sessionId); throw error }
    qrSession.current = result.sessionId
    setQrImageFailed(false)
    setQr({ imgurl: `${apiBase}/tieba-tone/login/qr/image?sessionId=${encodeURIComponent(result.sessionId)}`, expiresAt: result.expiresAt, sessionId: result.sessionId })
    setQrMessage('等待百度 App 扫码…')
  }

  const corpus = status?.corpus || {}
  const fields = [
    ['autoApply', '自动注入对话', 'switch'], ['scheduleEnabled', '定时学习', 'switch'],
    ['scheduleMode', '执行频率', 'select'], ['dailyHour', '每日执行时间（小时）', 'number'],
    ['timeZone', '定时任务时区', 'text'], ['forums', '目标贴吧（逗号分隔）', 'text'],
    ['postsPerForum', '每个吧抓取帖子数', 'number'], ['commentsPerPost', '每帖楼层数', 'number'],
    ['requestInterval', '请求间隔（毫秒）', 'number'], ['maxQuotes', '注入语录条数上限', 'number'],
    ['minCommentLength', '样本最短字数', 'number'], ['maxCommentLength', '样本最长字数', 'number'],
    ['userAgent', 'User-Agent', 'text'],
  ]
  const fieldInput = (key, type) => type === 'switch'
    ? h('input', { type: 'checkbox', checked: Boolean(form[key]), onChange: (e) => setForm({ ...form, [key]: e.target.checked }) })
    : type === 'select'
      ? h('select', { className: 'ab-input', value: form[key] || 'daily', onChange: (e) => setForm({ ...form, [key]: e.target.value }) }, h('option', { value: 'daily' }, '每天一次'), h('option', { value: 'hourly' }, '每小时一次'))
      : h('input', { className: 'ab-input', type, value: form[key] ?? '', onChange: (e) => setForm({ ...form, [key]: type === 'number' ? Number(e.target.value) : e.target.value }) })
  const cfg = status?.settings || {}
  const account = status?.account || {}
  const quotes = Array.isArray(corpus.quotes) ? corpus.quotes : []
  const logs = Array.isArray(status?.logs) ? status.logs : []
  const forums = Array.isArray(cfg.forums) ? cfg.forums.join('、') : String(cfg.forums || '未配置')
  const button = (label, name, action, disabled = false) => h(Btn, {
    disabled: Boolean(busy) || disabled, onClick: () => act(name, action),
  }, busy === name ? '处理中…' : label)
  const destructive = (name, label, action, disabled = false) => h('div', { className: 'ab-flex' },
    confirm === name
      ? h(React.Fragment, null,
        h('span', { className: 'ab-small' }, name === 'reset' ? '清空当前风格和语录？此操作不可撤销。' : '退出百度账号并清除已保存的登录信息？'),
        button('确认' + label, name, action, disabled),
        h(Btn, { disabled: Boolean(busy), onClick: () => setConfirm('') }, '取消'))
      : h(Btn, { disabled: Boolean(busy) || disabled, onClick: () => setConfirm(name) }, label))

  return h('div', { className: 'ab-grid' },
    h(Card, { title: '吧味学习机 · 概览', right: button('刷新状态', 'refresh', refresh) },
      error ? h('div', { className: 'ab-note err', role: 'alert' }, error) : null,
      !status ? h(Empty, { text: '正在读取状态…' }) : h(React.Fragment, null,
        h(Row, { label: '学习状态' }, status.running ? '正在学习…' : status.enabled ? '已启用' : '已停用'),
        h(Row, { label: '目标贴吧' }, forums),
        h(Row, { label: '自动注入对话' }, cfg.autoApply ? '已开启' : '已关闭'),
        h(Row, { label: '定时学习' }, cfg.scheduleEnabled
          ? `${cfg.scheduleMode === 'hourly' ? '每小时' : '每天 ' + String(cfg.dailyHour ?? 0).padStart(2, '0') + ':00'} · ${String(cfg.timeZone || 'Asia/Shanghai')}`
          : '未开启'),
        h(Row, { label: '学习成果' }, `${Number(corpus.sampleCount) || 0} 条样本 · ${quotes.length} 条语录`),
        h(Row, { label: '上次学习' }, date(corpus.learnedAt)),
        status.lastError ? h('p', { className: 'ab-note err', style: textStyle }, String(status.lastError)) : null),
      button(status?.running ? '正在学习…' : '立即学习', 'learn', () => post('learn', '学习请求已提交，进度会自动刷新。'), !status || status.running)),
    h(Card, { title: '学习设置' },
      fields.map(([key, label, type]) => h(Row, { key, label }, fieldInput(key, type))),
      h('label', null, '学习模型', h('select', {
        className: 'ab-input', value: model, disabled: Boolean(busy), onChange: (event) => setModel(event.target.value),
      }, h('option', { value: '' }, '使用默认对话模型'),
      model && !models.some((item) => JSON.stringify({ provider: item.provider, model: item.model }) === model)
        ? h('option', { value: model }, '当前已保存模型（列表暂未匹配）') : null,
      models.map((item) => { const value = JSON.stringify({ provider: item.provider, model: item.model }); return h('option', { key: value, value }, item.name || item.model) }))),
      modelError ? h('p', { className: 'ab-note warn' }, modelError) : null,
      button('保存设置', 'settings', () => save({ ...form, learningModel: model }))),
    h(Card, { title: '百度账号', desc: '仅用于读取贴吧内容；无需填写百度账号密码。' },
      h('p', { role: 'status' }, account.loggedIn ? '已登录：' + String(account.username || '百度用户') : '未登录'),
      account.loggedIn ? destructive('logout', '退出登录', () => { cancelQr(); return post('logout', '已退出登录') }) : null,
      h('h4', null, '百度扫码登录'),
      qr ? h('div', null,
        h('img', { src: qr.imgurl, alt: '百度登录二维码', onError: () => { if (qrSession.current === qr.sessionId) setQrImageFailed(true) }, style: { width: 200, maxWidth: '100%', background: '#fff' } }),
        h('p', { className: 'ab-small ab-muted' }, '有效期至：' + date(qr.expiresAt))) : null,
      h('p', { role: 'status', 'aria-live': 'polite' }, qrImageFailed ? '二维码图片加载失败，请重新获取。' : qrMessage || '点击获取二维码，使用百度 App 扫码并确认。'),
      h('div', { className: 'ab-flex' },
        button(qr ? '重新获取二维码' : '获取登录二维码', 'qr', startQr),
        qr || busy === 'qr' ? h(Btn, { onClick: () => cancelQr('已取消扫码登录') }, '取消扫码') : null),
      h('h4', null, '手动 BDUSS 登录'),
      h('label', null, 'BDUSS', h('input', {
        ref: bdussInput, type: 'password', className: 'ab-input', autoComplete: 'off',
        spellCheck: false, maxLength: 4096, placeholder: '粘贴 BDUSS 值（非完整 Cookie）', disabled: Boolean(busy),
      })),
      h('p', { className: 'ab-small ab-muted' }, '仅提交给当前扩展；不回显、不存浏览器。提交后立即清空输入框。'),
      button('保存并登录', 'manual', async () => {
        const bduss = String(bdussInput.current?.value || '').trim()
        if (bdussInput.current) bdussInput.current.value = ''
        if (!bduss || /[\s;\r\n]/.test(bduss)) { toast('请填写单独的 BDUSS 值，不含 Cookie 名称和分号。'); return }
        cancelQr()
        await post('login/manual', '登录信息已保存', { bduss })
      })),
    h(Card, { title: '当前风格和语录' },
      corpus.profile ? h('p', { style: textStyle }, String(corpus.profile)) : h(Empty, { text: '尚未学习到风格，请先点击「立即学习」。' }),
      h('h4', null, '代表性语录'),
      quotes.length ? h('ol', null, quotes.map((quote, index) => h('li', { key: index, style: textStyle },
        typeof quote === 'string' ? quote : String(quote?.text || '')))) : h('p', { className: 'ab-muted' }, '暂无语录'),
      destructive('reset', '清空语料', () => post('reset', '当前风格和语录已清空'), !status || status.running)),
    h(Card, { title: '运行日志', desc: '每 5 秒自动刷新；离开面板后停止刷新和扫码轮询。' },
      logs.length ? h('div', { style: { maxHeight: 320, overflow: 'auto' } }, logs.map((log, index) =>
        h('p', { key: index, className: 'ab-small', style: textStyle }, `${date(log?.time)} [${String(log?.level || 'info')}] ${String(log?.message || '')}`)))
        : h(Empty, { text: '暂无运行日志' })))
}
