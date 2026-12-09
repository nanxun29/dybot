// Self-learning dashboard panel; runs inside Aurabot's local React shell.
const { useEffect, useState } = React
const { Card, Btn, Row, Empty, Seg } = ui
const date = (value) => value ? new Date(value).toLocaleString('zh-CN') : '—'
const label = (item) => item.kind === 'jargon' ? `黑话「${item.term}」：${item.meaning}`
  : item.kind === 'exemplar' ? `对话示例：用户「${item.user}」→ 大肥鱼「${item.bot}」`
    : item.kind === 'relation' ? `关系印象：${item.impression}`
      : `${item.kind === 'persona' ? '人格增量' : '表达习惯'}：${item.text}`

return function SelfLearningPanel({ settings = {}, save, toast }) {
  const [state, setState] = useState(null)
  const [scopeKey, setScopeKey] = useState('')
  const [detail, setDetail] = useState(null)
  const [tab, setTab] = useState('overview')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [importText, setImportText] = useState('')
  const [showImport, setShowImport] = useState(false)
  const [models, setModels] = useState([])
  const [drafts, setDrafts] = useState({})

  async function refresh() {
    const next = await call('/self-learning/state')
    if (!next?.ok) throw new Error(next?.message || '状态读取失败')
    setState(next)
    const selected = scopeKey || next.list?.[0]?.key || ''
    if (selected && next.list?.some((s) => s.key === selected)) {
      setScopeKey(selected)
      const d = await call('/self-learning/scope?key=' + encodeURIComponent(selected))
      if (d?.ok) setDetail(d)
    } else { setScopeKey(''); setDetail(null) }
  }
  useEffect(() => {
    refresh().catch((e) => setError(e.message))
    call('/self-learning/models').then((r) => { if (r?.ok && Array.isArray(r.list)) setModels(r.list.filter((m) => m?.provider && m?.model)) }).catch(() => {})
  }, [])
  async function act(path, body, success = '') {
    setBusy(true); setError('')
    try {
      const result = await call(path, body)
      if (!result?.ok) throw new Error(result?.message || '操作失败')
      if (success) toast(success)
      await refresh()
      return result
    } catch (e) { setError(String(e.message || e)); return null }
    finally { setBusy(false) }
  }
  async function selectScope(key) {
    setScopeKey(key); setDetail(null)
    try {
      const d = await call('/self-learning/scope?key=' + encodeURIComponent(key))
      if (!d?.ok) throw new Error(d?.message || '读取档案失败')
      setDetail(d); setError('')
    } catch (e) { setError(String(e.message || e)) }
  }
  const current = (state?.list || []).find((s) => s.key === scopeKey)
  const modelKey = settings.learningProvider && settings.learningModel ? JSON.stringify([settings.learningProvider, settings.learningModel]) : ''
  const reviews = detail?.reviews || []
  const samples = detail?.pairs || []
  const messages = detail?.messages || []
  const Button = ({ children, onClick, kind = 'ghost', disabled = false }) => h(Btn, { small: true, kind, disabled: busy || disabled, onClick }, children)

  return h('div', { className: 'ab-grid' },
    h(Card, { title: '自学习 · 控制台', desc: '记录对话样本，归纳表达和群聊词条；模型建议先审核，符合类型的内容获批后进入上下文，关系印象仅保留在档案中。' },
      error ? h('div', { className: 'ab-note err', role: 'alert' }, error) : null,
      state?.storageReady === false ? h('div', { className: 'ab-note warn' }, state.storageError || '数据文件只读保护中') : null,
      h(Row, { label: '学习模型', hint: '留空时使用 Aurabot 默认模型。' },
        h('select', { className: 'ab-input', value: modelKey, onChange: (e) => {
          const selected = e.target.value ? JSON.parse(e.target.value) : ['', '']
          save({ learningProvider: selected[0], learningModel: selected[1] }).catch?.((err) => setError(String(err.message || err)))
        } }, h('option', { value: '' }, '跟随默认模型'), models.map((m) => h('option', { key: `${m.provider}/${m.model}`, value: JSON.stringify([m.provider, m.model]) }, `${m.provider} / ${m.model}`)))),
      h('div', { className: 'ab-flex' },
        h('span', { className: 'ab-badge' }, !settings.enabled ? '模块已关闭' : settings.captureEnabled ? '采集开启' : '采集关闭，仅保留已学资料'),
        h('span', { className: 'ab-small ab-muted' }, '全局开关及白/黑名单在上方模块设置里调整'),
        h(Button, { onClick: () => refresh().catch((e) => setError(e.message)) }, '刷新')),
      h('div', { className: 'ab-grid', style: { gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 8, marginTop: 10 } },
        [['会话', state?.scopes ?? '—'], ['已配对样本', state?.samples ?? '—'], ['原始消息', state?.messages ?? '—'], ['待审核', state?.pending ?? '—'], ['已批准', state?.approved ?? '—']].map(([name, value]) => h('div', { className: 'ab-card', key: name }, h('div', { className: 'ab-small ab-muted' }, name), h('strong', null, String(value))))),
      h('div', { className: 'ab-flex', style: { marginTop: 10 } },
        h('select', { className: 'ab-input', value: scopeKey, onChange: (e) => selectScope(e.target.value), style: { maxWidth: 300 } },
          h('option', { value: '' }, '选择会话 / 人格档案'), (state?.list || []).map((s) => h('option', { key: s.key, value: s.key }, `${s.chat} · ${s.persona} · ${s.samples} 组样本`))),
        h(Button, { kind: 'primary', disabled: !scopeKey, onClick: () => act('/self-learning/learn', { key: scopeKey }, '学习任务完成') }, '立即学习'),
        h(Button, { onClick: () => setShowImport(!showImport), disabled: !scopeKey }, showImport ? '收起导入' : '导入消息'),
        h(Button, { disabled: !detail, onClick: () => {
          const blob = new Blob([JSON.stringify(detail.pairs.map(({ user, bot, at }) => ({ user, bot, at })), null, 2)], { type: 'application/json' })
          const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'self-learning-' + scopeKey.slice(0, 8) + '.json'; a.click(); URL.revokeObjectURL(a.href)
        } }, '导出档案')),
      showImport ? h('div', { className: 'ab-grid', style: { marginTop: 10 } },
        h('textarea', { className: 'ab-textarea', rows: 4, maxLength: 30000, value: importText, placeholder: '粘贴 JSON 数组：原始消息 [{"text":"消息内容"}]；对话对 [{"user":"用户消息","bot":"机器人回复"}]', onChange: (e) => setImportText(e.target.value) }),
        h(Button, { kind: 'primary', onClick: async () => {
          let items
          try { items = JSON.parse(importText); if (!Array.isArray(items)) throw new Error('导入内容必须是 JSON 数组') }
          catch (e) { setError(e.message); return }
          const result = await act('/self-learning/import', { key: scopeKey, items }, '导入完成')
          if (result) setImportText('')
        } }, '导入最多 500 条消息')) : null),

    h(Card, { title: '档案内容', right: h(Seg, { value: tab, options: [{ value: 'overview', label: '概览' }, { value: 'reviews', label: '审核队列' }, { value: 'samples', label: '样本' }, { value: 'raw', label: '原始消息' }, { value: 'logs', label: '日志' }], onChange: setTab }) },
      !scopeKey ? h(Empty, { text: '还没有采集档案。打开采集开关，并产生几轮真实对话后会显示在这里。' })
        : !detail ? h(Empty, { text: '正在读取档案…' })
          : tab === 'overview' ? h('div', null,
            h(Row, { label: '会话' }, detail.chat + ' · 人格 ' + (current?.persona || 'default')),
            h(Row, { label: '样本 / 消息' }, `${detail.pairs.length} 组 / ${detail.messages.length} 条`),
            h(Row, { label: '学习次数' }, `${detail.stats?.analyses || 0} · 最近 ${date(detail.lastLearnAt)}`),
            h(Row, { label: '最近活动' }, date(current?.lastActive)),
            h(Row, { label: '保留策略' }, `${Number(settings.retentionDays) || 30} 天；样本上限 ${Number(settings.maxPairs) || 200}`),
            h('div', { className: 'ab-flex', style: { marginTop: 10 } },
              h(Button, { disabled: !scopeKey, onClick: () => { if (window.confirm('清除当前档案的样本、审核记录和学习结果？')) act('/self-learning/clear', { key: scopeKey, confirm: true }, '档案已清除') } }, '清除当前档案')))
            : tab === 'reviews' ? reviews.length ? h('div', { className: 'ab-grid', style: { gap: 8 } }, reviews.slice().reverse().map((item) => {
              const draft = drafts[item.id] || item
              const field = (key, label, rows = 2) => h('label', { className: 'ab-small', style: { display: 'grid', gap: 5 } }, label,
                h('textarea', { className: 'ab-textarea', rows, maxLength: 500, value: draft[key] || '', onChange: (e) => setDrafts({ ...drafts, [item.id]: { ...draft, [key]: e.target.value } }) }))
              return h('div', { key: item.id, className: 'ab-card' },
                h('div', { className: 'ab-flex', style: { justifyContent: 'space-between' } }, h('strong', null, item.kind), h('span', { className: 'ab-badge' }, item.status)),
                item.status === 'pending' ? h('div', { className: 'ab-grid', style: { gap: 6 } },
                  item.kind === 'jargon' ? h('div', null, field('term', '词条', 1), field('meaning', '释义', 2))
                    : item.kind === 'exemplar' ? h('div', null, field('user', '用户示例', 2), field('bot', '回复示例', 2), field('note', '场景说明', 1))
                      : item.kind === 'relation' ? field('impression', '互动印象', 2) : field('text', item.kind === 'persona' ? '人格增量' : '表达习惯', 3)) : h('p', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, label(item)),
                item.status === 'pending' ? h('div', { className: 'ab-flex' },
                  h(Button, { kind: 'primary', onClick: () => act('/self-learning/review', { key: scopeKey, id: item.id, decision: 'approved', patch: drafts[item.id] || {} }, '已审核；符合条件的内容进入后续上下文') }, '保存并批准'),
                  h(Button, { onClick: () => { setDrafts({ ...drafts, [item.id]: item }); act('/self-learning/review', { key: scopeKey, id: item.id, decision: 'rejected' }, '已驳回') } }, '驳回')) : null,
                h(Button, { onClick: () => act('/self-learning/delete-review', { key: scopeKey, id: item.id }, '已删除') }, '删除')
              )
            }))
              : h(Empty, { text: '当前档案没有审核建议。运行一次学习来生成候选。' })
              : tab === 'samples' ? samples.length ? h('div', { className: 'ab-grid', style: { gap: 8 } }, samples.slice().reverse().map((item) => h('div', { key: item.id, className: 'ab-card' },
                h('div', { className: 'ab-small ab-muted' }, `对话样本 · ${date(item.at)}`),
                h('p', { style: { whiteSpace: 'pre-wrap' } }, '用户：' + item.user), h('p', { style: { whiteSpace: 'pre-wrap' } }, '回复：' + item.bot),
                h(Button, { onClick: () => { if (window.confirm('删除这组学习样本？')) act('/self-learning/delete-sample', { key: scopeKey, id: item.id }, '样本已删除') } }, '删除样本'))))
                : h(Empty, { text: '尚无完整对话对；只有用户消息和机器人回复都记录成功后才会形成样本。' })
                : tab === 'raw' ? messages.length ? h('div', { className: 'ab-grid', style: { gap: 8 } }, messages.slice().reverse().map((item) => h('div', { key: item.id, className: 'ab-card' },
                  h('div', { className: 'ab-flex', style: { justifyContent: 'space-between' } }, h('span', { className: 'ab-small ab-muted' }, `${item.role === 'bot' ? '机器人回复' : '用户消息'}${item.filtered ? '（已过滤）' : ''} · ${date(item.at)}`), item.filtered ? h('span', { className: 'ab-badge warn' }, '过滤：' + item.reason) : null),
                  h('p', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, item.text || '内容因过滤规则未保存'),
                  h(Button, { onClick: () => { if (window.confirm('删除这条原始消息？')) act('/self-learning/delete-sample', { key: scopeKey, id: item.id }, '消息已删除') } }, '删除消息'))))
                  : h(Empty, { text: '当前档案暂无原始消息。' })
                : (state?.logs || []).length ? h('div', { style: { maxHeight: 360, overflow: 'auto' } }, state.logs.slice().reverse().map((log, i) => h('p', { key: i, className: 'ab-small', style: { whiteSpace: 'pre-wrap' } }, `${date(log.at)} [${log.level}] ${log.message}`))) : h(Empty, { text: '暂无运行日志' }))
    )
}
