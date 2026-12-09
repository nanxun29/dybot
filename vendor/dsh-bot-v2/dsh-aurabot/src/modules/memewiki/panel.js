// Aurabot module panel: local dictionary search, CRUD, and preference controls.
const { useEffect, useState } = React
const { Card, Btn, Row, Empty, Switch } = ui

return function MemeWikiPanel({ settings = {}, save, toast }) {
  const [status, setStatus] = useState(null)
  const [query, setQuery] = useState('')
  const [items, setItems] = useState([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [editing, setEditing] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [update, setUpdate] = useState(null)
  const [checking, setChecking] = useState(false)
  const [degree, setDegree] = useState(Number(settings.degree) || 50)
  const pageSize = 30
  useEffect(() => { setDegree(Number(settings.degree) || 50) }, [settings.degree])

  async function load(q = query, nextOffset = 0) {
    setBusy(true)
    setError('')
    try {
      const [state, page] = await Promise.all([
        call('/memewiki/state'),
        call('/memewiki/list?q=' + encodeURIComponent(q) + '&limit=' + pageSize + '&offset=' + nextOffset),
      ])
      if (!state?.ok || !page?.ok) throw new Error('状态或词条列表读取失败')
      setStatus(state)
      setItems(page.items || [])
      setTotal(Number(page.total) || 0)
      setOffset(nextOffset)
    } catch (e) { setError('读取失败：' + String(e.message || e)) }
    finally { setBusy(false) }
  }
  useEffect(() => { load('', 0) }, [])

  async function act(path, body, done) {
    setBusy(true)
    setError('')
    try {
      const result = await call(path, body)
      if (!result?.ok) throw new Error(result?.error || '操作失败')
      done?.(result)
      await load(query, offset)
    } catch (e) { setError(String(e.message || e)) }
    finally { setBusy(false) }
  }
  function setPreference(patch) {
    save(patch).catch?.((e) => setError('设置保存失败：' + String(e.message || e)))
  }
  async function checkUpdate() {
    setChecking(true)
    setUpdate(null)
    try { setUpdate(await call('/memewiki/check-update')) }
    catch (e) { setUpdate({ ok: false, error: String(e.message || e) }) }
    finally { setChecking(false) }
  }
  async function edit(item) {
    try {
      const result = await call('/memewiki/get?title=' + encodeURIComponent(item.title))
      if (!result?.ok) throw new Error(result?.error || '词条读取失败')
      setEditing({ ...result.item, isNew: false })
    } catch (e) { setError(String(e.message || e)) }
  }
  const field = (key, label, multiline = false) => h('label', { className: 'ab-small', style: { display: 'grid', gap: 5 } }, label,
    multiline
      ? h('textarea', { className: 'ab-textarea', rows: key === 'usage' || key === 'origin' ? 4 : 2, value: editing[key] || '', onChange: (e) => setEditing({ ...editing, [key]: e.target.value }) })
      : h('input', { className: 'ab-input', value: editing[key] || '', disabled: key === 'title' && !editing.isNew, onChange: (e) => setEditing({ ...editing, [key]: e.target.value }) }))

  return h('div', { className: 'ab-grid' },
    h(Card, { title: '梗百科 · 控制面板', desc: '内置离线词库；自动预查、查词工具与词条修改均在本机完成。' },
      error ? h('div', { className: 'ab-note err', role: 'alert' }, error) : null,
      h(Row, { label: '词库条数' }, status ? `${status.total} 条${status.builtAt ? ' · 建于 ' + status.builtAt : ''}` : '读取中'),
      h(Row, { label: '词库位置' }, status?.file || '准备词库中'),
      status?.writable === false ? h('div', { className: 'ab-note warn' }, '词库当前为只读，词条管理不可用。') : null,
      h(Row, { label: '自动预查', hint: '识别到问梗或词库梗词时，提前把相关词条交给模型。' },
        h(Switch, { on: settings.autoLookup !== false, onChange: (value) => setPreference({ autoLookup: value }) })),
      h(Row, { label: '手动接管玩梗尺度', hint: '关闭时由大肥鱼按上下文自行判断。' },
        h(Switch, { on: settings.degreeOverride === true, onChange: (value) => setPreference({ degreeOverride: value }) })),
      settings.degreeOverride === true ? h(Row, { label: `尺度 ${degree} / 100` },
        h('input', { type: 'range', min: 0, max: 100, step: 5, value: degree, style: { width: '100%' }, onChange: (e) => setDegree(Number(e.target.value)), onMouseUp: () => setPreference({ degree }), onTouchEnd: () => setPreference({ degree }) })) : null,
      h('div', { className: 'ab-flex' },
        h(Btn, { small: true, onClick: () => load(query, offset), disabled: busy }, '刷新词库'),
        h(Btn, { small: true, onClick: checkUpdate, disabled: checking }, checking ? '检查中…' : '检查原插件更新'),
        h('span', { className: 'ab-small ab-muted' }, '当前移植版 v' + (status?.version || '—'))),
      update ? h('div', { className: 'ab-note', role: 'status' }, update.ok
        ? update.updateAvailable ? `原插件有更新：v${update.sourceVersion} → v${update.latest}（移植版 v${update.current}）· ${update.repository}` : `原插件版本已最新：v${update.sourceVersion}（移植版 v${update.current}）`
        : '更新检查失败：' + update.error) : null),

    h(Card, { title: '词条管理', desc: '搜索、添加、修改或删除词条；保存后下一轮聊天即可使用。' },
      h('div', { className: 'ab-flex' },
        h('input', { className: 'ab-input', value: query, placeholder: '搜索标题、标签、摘要或别名', onChange: (e) => setQuery(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') load(query, 0) } }),
        h(Btn, { small: true, onClick: () => load(query, 0), disabled: busy }, '搜索'),
        h(Btn, { small: true, kind: 'primary', onClick: () => setEditing({ title: '', slug: '', tags: '', aliases: '', usage: '', origin: '', summary: '', other: '', isNew: true }) }, '＋ 新建词条')),
      editing ? h(Card, { title: editing.isNew ? '新增词条' : '编辑：' + editing.title },
        field('title', '标题（梗名 / 黑话）'),
        field('tags', '标签'),
        field('aliases', '别名（逗号分隔）'),
        field('usage', '怎么用 / 怎么接', true),
        field('origin', '出处 / 来历', true),
        field('summary', '摘要', true),
        h('div', { className: 'ab-flex' },
          h(Btn, { small: true, onClick: () => setEditing(null), disabled: busy }, '取消'),
          h(Btn, { small: true, kind: 'primary', disabled: busy, onClick: () => act('/memewiki/save', editing, () => { setEditing(null); toast('词条已保存') }) }, busy ? '保存中…' : '保存词条'))) : null,
      items.length ? h('div', { className: 'ab-grid', style: { gap: 8 } }, items.map((item) => h('div', { key: item.title, className: 'ab-card' },
        h('div', { className: 'ab-flex', style: { justifyContent: 'space-between' } },
          h('strong', null, item.title),
          h('span', { className: 'ab-small ab-muted' }, item.tags || '')),
        h('div', { className: 'ab-small ab-muted', style: { marginTop: 5 } }, String(item.summary || item.usage || item.origin || '暂无释义').slice(0, 240)),
        h('div', { className: 'ab-flex', style: { marginTop: 8 } },
          h(Btn, { small: true, onClick: () => edit(item), disabled: busy }, '编辑'),
          h(Btn, { small: true, kind: 'ghost', disabled: busy, onClick: () => { if (window.confirm(`确定删除「${item.title}」？`)) act('/memewiki/delete', { title: item.title }, () => toast('词条已删除')) } }, '删除')))))
        : h(Empty, { text: busy ? '读取中…' : '没有匹配词条' }),
      h('div', { className: 'ab-flex', style: { justifyContent: 'center' } },
        h(Btn, { small: true, disabled: busy || offset <= 0, onClick: () => load(query, Math.max(0, offset - pageSize)) }, '上一页'),
        h('span', { className: 'ab-small ab-muted' }, `${total ? Math.floor(offset / pageSize) + 1 : 0} / ${Math.max(1, Math.ceil(total / pageSize))} 页 · ${total} 条`),
        h(Btn, { small: true, disabled: busy || offset + pageSize >= total, onClick: () => load(query, offset + pageSize) }, '下一页'))))
}
