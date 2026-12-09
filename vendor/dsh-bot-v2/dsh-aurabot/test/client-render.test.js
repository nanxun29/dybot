import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

function loadPage(storage) {
  let loaded
  const React = {
    Component: class {},
    createElement(type, props, ...children) {
      const allChildren = children.flat().filter((child) => child !== undefined && child !== null && child !== false)
      return { type, props: { ...(props || {}), ...(allChildren.length ? { children: allChildren.length === 1 ? allChildren[0] : allChildren } : {}) } }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      return [state[index], (value) => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
    },
    useEffect() {},
    useRef(value) { return { current: value } },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
  }
  const modules = {
    load(definition) { loaded = definition },
  }
  vm.runInNewContext(source.replace('exports.AurabotPage = AurabotPage', 'exports.Voice = Voice; exports.AurabotPage = AurabotPage'), { window: { __ModuleLoader__: modules }, localStorage: storage }, { filename: 'client.js' })
  const exports = loaded.factory((id) => {
    assert.equal(id, 'react')
    return React
  })
  let cursor = 0
  let state = []
  const config = {
    setupDone: false, enabled: false, dryRun: true, botQQ: '12345678', ownerQQ: '87654321', ownerName: '主人',
    persona: { current: 'default' }, allow: { groups: [] }, group: {}, merge: {}, model: {}, chatModels: {}, snowluma: {},
    voice: { enabled: true }, stickers: { enabled: true }, imageGen: { enabled: true }, diary: { enabled: true },
    speakUp: { enabled: true }, mood: { enabled: true }, memory: {}, song: { enabled: true }, bili: { enabled: true },
    douyin: { enabled: true }, local: {}, ext: {},
  }
  const st = {
    config, version: 'test', personas: [{ id: 'default', name: '默认人格' }], modules: [
      'voice', 'stickers', 'imagegen', 'diary', 'qzone-social', 'speakup', 'mood', 'memory', 'self-evolution', 'angel-memory', 'song', 'bili', 'douyin',
    ].map((id) => ({ id, running: true })),
    mood: { label: '平静' }, selfEvolution: { state: { energy: 72, mood: 66, socialNeed: 42, satiety: 81 }, effects: [{ name: '精神不错' }], todos: [{ title: '找主人聊聊' }] },
    onebot: { state: 'unconfigured', login: null, endpoint: {} },
    snowluma: { installed: false, running: false }, stats: {},

  }
  const draft = { ...config, ownerName: '尚未保存' }
  state = [st, '', draft]
  const render = () => {
    cursor = 0
    return exports.AurabotPage()
  }
  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join(' ')
    return textOf(node.props?.children)
  }
  const walk = (node, fn) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach((child) => walk(child, fn))
    fn(node)
    if (node.type?.name === 'Connect' || node.type?.name === 'Access') return walk(node.type(node.props), fn)
    if (node.type?.name === 'Mood') {
      const previous = { state, cursor }
      state = []
      cursor = 0
      try { return walk(node.type(node.props), fn) } finally { state = previous.state; cursor = previous.cursor }
    }
    walk(node.props?.children, fn)
  }
  return { render, walk, textOf, state, storage, Voice: exports.Voice }
}

for (const setupDone of [false, true]) {
  test(`client renders settings without a wizard when setupDone=${setupDone}`, () => {
    const saved = {}
    const storage = {
      getItem: (key) => saved[key] ?? null,
      setItem: (key, value) => { saved[key] = value },
    }
    const app = loadPage(storage)
    app.state[0].config.setupDone = setupDone
    let tree = app.render()
    const tabs = []
    app.walk(tree, (node) => { if (node.props?.role === 'tab') tabs.push(node) })
    assert.ok(tabs.some((node) => app.textOf(node).includes('人格')))
    assert.ok(tabs.some((node) => app.textOf(node).includes('连接')))
    assert.ok(tabs.some((node) => app.textOf(node).includes('权限')))
    assert.equal(app.textOf(tree).includes('设置向导'), false)
    assert.ok(saved['aurabot.tab'] === undefined)
    assert.ok(tabs.find((node) => node.props['aria-selected']) && app.textOf(tabs.find((node) => node.props['aria-selected'])).includes('人格'))

    const savebar = []
    app.walk(tree, (node) => { if (node.props?.className === 'ab-savebar') savebar.push(node) })
    assert.equal(savebar.length, 1)
    assert.ok(app.textOf(savebar[0]).includes('保存设置'))

    tabs.find((node) => app.textOf(node).includes('连接')).props.onClick()
    tree = app.render()
    assert.equal(saved['aurabot.tab'], 'connect')
    const connectionLabels = []
    app.walk(tree, (node) => { if (node.props?.label) connectionLabels.push(node.props.label) })
    assert.ok(connectionLabels.includes('机器人 QQ 号'))
    tabs.find((node) => app.textOf(node).includes('权限')).props.onClick()
    tree = app.render()
    assert.equal(saved['aurabot.tab'], 'access')
    const labels = []
    app.walk(tree, (node) => { if (node.props?.label) labels.push(node.props.label) })
    assert.ok(labels.includes('主人 QQ 号'))
    assert.ok(labels.includes('她怎么称呼你'))
  })
}

test('BreezeBlue voice panel tolerates a legacy draft without its nested config', () => {
  const app = loadPage({ getItem: () => null, setItem() {} })
  const props = { st: { voice: { edgeInstalled: false } }, draft: { voice: { enabled: true, engine: 'breezeblue' } }, setDraft() {}, toast() {}, reload() {} }
  assert.doesNotThrow(() => app.Voice(props))
})

test('抖音管理页在抖音模块停用时仍可进入', () => {
  const app = loadPage({ getItem: (key) => key === 'aurabot.tab' ? 'douyin' : null, setItem() {} })
  app.state[0].modules = app.state[0].modules.filter((module) => module.id !== 'douyin')
  const tree = app.render()
  const tabs = []
  app.walk(tree, (node) => { if (node.props?.role === 'tab') tabs.push(node) })
  assert.ok(tabs.some((node) => app.textOf(node).includes('抖音')))
  assert.ok(app.textOf(tabs.find((node) => node.props['aria-selected'])).includes('抖音'))
})

test('client restores a previously selected valid tab', () => {
  const app = loadPage({ getItem: (key) => key === 'aurabot.tab' ? 'connect' : null, setItem() {} })
  const tree = app.render()
  const tabs = []
  app.walk(tree, (node) => { if (node.props?.role === 'tab') tabs.push(node) })
  assert.ok(app.textOf(tabs.find((node) => node.props['aria-selected'])).includes('连接'))
})

test('心情与记忆页显示 Persona Sim 状态卡', () => {
  const app = loadPage({ getItem: (key) => key === 'aurabot.tab' ? 'mood' : null, setItem() {} })
  const tree = app.render()
  const cards = []
  app.walk(tree, (node) => { if (node.props?.title === 'Persona Sim 近况') cards.push(node) })
  assert.equal(cards.length, 1)
  assert.match(app.textOf(cards[0]), /活力.*72/)
  assert.match(app.textOf(cards[0]), /找主人聊聊/)
})

test('心情与记忆页提供天使之魂知识库卡片', () => {
  const app = loadPage({ getItem: (key) => key === 'aurabot.tab' ? 'mood' : null, setItem() {} })
  const tree = app.render()
  const cards = []
  app.walk(tree, (node) => { if (node.type?.name === 'AngelKnowledgeCard') cards.push(node) })
  assert.equal(cards.length, 1)
})

// 暴露词法内组件仅用于测试，生产 client 不添加测试出口。
test('扩展面板局部保存同步 dirty draft，保留其它未保存字段', async () => {
  let loaded, succeeds = true
  const requests = []
  const React = {
    Component: class {},
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState: (value) => [value === null ? function LoadedPanel() {} : value, () => {}],
    useEffect() {},
  }
  vm.runInNewContext(source.replace('exports.AurabotPage = AurabotPage', 'exports.ExtPage = ExtPage; exports.ExtPanel = ExtPanel; exports.AurabotPage = AurabotPage'), {
    window: { __ModuleLoader__: { load: (definition) => { loaded = definition } } },
    fetch: async (url, options) => {
      requests.push([url, JSON.parse(options.body)])
      return { json: async () => ({ ok: succeeds }) }
    },
  })
  const { ExtPage, ExtPanel } = loaded.factory(() => React)
  const mod = { id: 'tieba-tone', panel: true, settings: [] }
  let draft = { ownerName: '尚未保存', ext: { 'tieba-tone': { forums: '未保存的吧', learningModel: 'old' }, other: { on: true } } }
  const page = ExtPage({ st: { modules: [mod], config: { ext: {} } }, draft,
    setDraft: (update) => { draft = update(draft) }, toast() {}, reload() {}, mod: mod.id })
  const node = page.props.children.find((child) => child?.type === ExtPanel)
  assert.ok(node)
  const panel = ExtPanel(node.props)
  const comp = panel.props.children[0]
  await comp.props.save({ learningModel: 'new' })
  assert.equal(draft.ext['tieba-tone'].learningModel, 'new')
  assert.equal(draft.ext['tieba-tone'].forums, '未保存的吧')
  assert.equal(draft.ownerName, '尚未保存')
  assert.equal(draft.ext.other.on, true)
  assert.equal(requests[0][0], '/aurabot/api/save')
  assert.equal(requests[0][1].ext['tieba-tone'].learningModel, 'new')
  succeeds = false
  await comp.props.save({ learningModel: 'failed' })
  assert.equal(draft.ext['tieba-tone'].learningModel, 'new')
})
