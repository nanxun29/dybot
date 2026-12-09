import { defineTool, str } from '../../tools/tools.js'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { workspaceDirOf } from '../../chat/hub.js'

const API_PATH = '/astrbot_phone_control_mirror/aurabot'
const DASHBOARD_ROUTES = new Set([
  'dashboard/overview', 'dashboard/series', 'dashboard/learning', 'dashboard/learning/delete',
  'dashboard/diary', 'dashboard/diary/delete', 'dashboard/vectors', 'dashboard/vectors/graph',
  'dashboard/vectors/delete', 'dashboard/images', 'dashboard/images/preview',
  'dashboard/images/update', 'dashboard/images/delete', 'dashboard/mesh',
  'dashboard/mesh/action', 'dashboard/mesh/ca', 'dashboard/app-connection', 'dashboard/app-apk',
])

export default {
  id: 'phone-control',
  name: '安卓手机控制（AstrBot 兼容）',
  version: '0.1.0',
  description: '通过受令牌保护的 AstrBot Phone Control bridge 接入手机工具、命令、浏览、记忆、组网、抓包和监控能力',
  panel: 'panel.js', keepPanel: true, settingsInPanel: true,
  files: [
    'modules/phone-control/panel.js', 'modules/phone-control/dashboard/index.html',
    'modules/phone-control/dashboard/app.js', 'modules/phone-control/dashboard/graph.js',
    'modules/phone-control/dashboard/style.css', 'modules/phone-control/dashboard/LICENSE',
  ],
  defaults: { bridgeUrl: '', token: '' },
  settings: [
    { key: 'bridgeUrl', label: 'AstrBot 地址', type: 'text', hint: '仅 HTTPS；本机开发可用 http://127.0.0.1' },
    { key: 'token', label: 'Bridge Token', type: 'password' },
  ],
  setup(api) {
    let manifest = []
    let lastError = ''
    let currentAttachments = []
    let currentAttachmentsAt = 0

    const endpoint = (path) => {
      const s = api.settings()
      if (!s.bridgeUrl || !s.token) throw new Error('请在手机控制面板填写 AstrBot 地址与 Bridge Token')
      const base = new URL(s.bridgeUrl)
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
      if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) throw new Error('手机控制 Bridge 仅允许 HTTPS（本机回环开发地址除外）')
      base.pathname = `${base.pathname.replace(/\/$/, '')}${API_PATH}/${path}`
      base.search = ''
      base.hash = ''
      return { url: base, token: s.token }
    }
    const sameOrigin = (req) => {
      const origin = req?.headers?.origin
      if (!origin) return true
      try { return new URL(origin).host === req.headers.host } catch { return false }
    }
    const safeError = (error) => {
      const token = String(api.settings().token || '')
      const message = String(error?.message || error)
      return (token ? message.split(token).join('[redacted]') : message).slice(0, 300)
    }
    const request = async (path, body, method, query = {}) => {
      const { url, token } = endpoint(path)
      if (query && Object.keys(query).length) url.search = new URLSearchParams(query).toString()
      const verb = method || (body ? 'POST' : 'GET')
      const response = await fetch(url, {
        method: verb,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      })
      const text = await response.text()
      if (text.length > 2_000_000) throw new Error('Bridge 响应超出大小上限')
      let data
      try { data = JSON.parse(text) } catch { throw new Error(`Bridge 返回无效 JSON（HTTP ${response.status}）`) }
      if (!response.ok) throw new Error(data?.message || `Bridge HTTP ${response.status}`)
      return data
    }
    const downloadRemoteFile = async (fileId, sha256) => {
      if (!/^[0-9a-f]{32}(?:\.[A-Za-z0-9]{1,8})?$/.test(fileId)
        || !/^[a-f0-9]{64}$/.test(sha256 || '')) throw new Error('Bridge 文件标识或 SHA256 无效')
      const limit = Math.min(20, Math.max(1, Number(api.config().files?.maxMB) || 50)) * 1024 * 1024
      let size = null
      const chunks = []
      for (let offset = 0; size === null || offset < size;) {
        const length = Math.min(1_000_000, size === null ? 1_000_000 : size - offset)
        const part = await request('file-chunk', undefined, 'GET', { file_id: fileId, offset, length })
        if (part?.file_id !== fileId || part?.offset !== offset || !Number.isSafeInteger(part?.size)
          || part.size < 0 || part.size > limit || typeof part.data !== 'string'
          || !/^[A-Za-z0-9+/]*={0,2}$/.test(part.data)) throw new Error('Bridge 文件分块格式错误或超出大小上限')
        if (size === null) size = part.size
        if (part.size !== size) throw new Error('Bridge 文件在传输期间发生变化')
        const data = Buffer.from(part.data, 'base64')
        if (data.toString('base64') !== part.data || data.length !== Math.min(length, size - offset)) throw new Error('Bridge 文件分块长度校验失败')
        chunks.push(data)
        offset += data.length
      }
      const data = Buffer.concat(chunks)
      if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('Bridge 文件 SHA256 校验失败')
      return { data, name: fileId }
    }
    const uploadAttachment = async (attachment) => {
      const onebotFileId = String(attachment?.data?.file || '')
      if (!onebotFileId || onebotFileId.length > 1024) throw new Error('当前 QQ 文件标识无效')
      const info = await api.onebot('get_file', { file_id: onebotFileId }, { timeoutMs: 15_000 })
      const source = String(info?.file || '')
      if (!isAbsolute(source)) throw new Error('OneBot 未返回本机文件路径')
      const path = realpathSync(source)
      const stat = statSync(path)
      const cfg = api.config()
      const roots = [workspaceDirOf(cfg), ...(Array.isArray(cfg.files?.dirs) ? cfg.files.dirs : [])]
        .filter(Boolean).flatMap((root) => { try { return [realpathSync(resolve(String(root)))] } catch { return [] } })
      const permitted = roots.some((root) => {
        const rel = relative(root, path)
        return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
      })
      if (!permitted || !stat.isFile()) throw new Error('QQ 附件路径超出允许读取目录')
      if (stat.size < 1 || stat.size > 20 * 1024 * 1024) throw new Error('QQ 附件需在 1 字节至 20 MiB 之间')
      const data = readFileSync(path)
      const digest = createHash('sha256').update(data).digest('hex')
      const transferId = randomUUID().replaceAll('-', '')
      const cleanName = String(attachment.data.name || path.split(/[\\/]/).pop() || 'attachment.bin')
        .slice(0, 128).replace(/[^A-Za-z0-9._ -]/g, '_')
      const name = `${/^[A-Za-z0-9]/.test(cleanName) ? '' : 'attachment'}${cleanName || '.bin'}`.slice(0, 128)
      let fileId = ''
      for (let offset = 0; offset < data.length;) {
        const chunk = data.subarray(offset, Math.min(data.length, offset + 700_000))
        const part = await request('file-upload', {
          transfer_id: transferId, name, size: data.length, sha256: digest, offset,
          data: chunk.toString('base64'),
        }, 'POST')
        offset += chunk.length
        if (part?.offset !== offset) throw new Error('Bridge 附件上传偏移校验失败')
        if (part.done) fileId = String(part.file_id || '')
      }
      if (!/^[0-9a-f]{32}(?:\.[A-Za-z0-9]{1,8})?$/.test(fileId)) throw new Error('Bridge 未确认附件已完整接收')
      return fileId
    }
    const refresh = async () => {
      try {
        const result = await request('tools')
        manifest = Array.isArray(result?.tools) ? result.tools.filter((t) => t && typeof t === 'object' && !Array.isArray(t)
          && /^phone_[a-z0-9_]{1,80}$/.test(t.name)
          && t.parameters && typeof t.parameters === 'object' && !Array.isArray(t.parameters)
          && JSON.stringify(t.parameters).length <= 64_000).slice(0, 200).map((t) => ({
            name: t.name, description: String(t.description || '').slice(0, 4_000), parameters: t.parameters,
          })) : []
        lastError = ''
      } catch (error) {
        manifest = []
        lastError = safeError(error)
      }
    }
    void refresh()
    api.every(60_000, refresh, '刷新手机工具清单')

    const ownerChat = (chat) => chat?.kind === 'private' && api.isOwner(chat.userId)
    api.on('onebot', (event) => {
      if (event?.post_type !== 'message' || event.message_type !== 'private'
        || String(event.user_id || '') !== String(api.config().ownerQQ || '')) return
      currentAttachments = Array.isArray(event.message) ? event.message.filter((segment) => segment?.type === 'file').slice(0, 10) : []
      currentAttachmentsAt = currentAttachments.length ? Date.now() : 0
    })
    api.rule(() => '安卓手机控制通过 phone_control_help 查询远端工具参数；仅主人私聊可用。工具执行继续受 Phone Control 自身用户白名单、设备门禁、互动配额和功能开关约束。')
    api.tool(({ chat }) => {
      if (!ownerChat(chat)) return []
      return [defineTool({
        name: 'phone_control',
        description: '在主人私聊中操作已连接的安卓手机。tool 填 phone_* 工具名，arguments 填该工具参数；可先用 phone_control_help 查询工具和参数。覆盖设备控制、截屏、App、浏览/学习、后台任务、验证、文件、组网、抓包与保存图片。',
        properties: {
          tool: str(`手机工具名：${manifest.map((t) => t.name).join(', ') || 'phone_status, phone_screen, phone_tap, phone_swipe, phone_open_app, phone_browse, phone_start_background_task 等'}`),
          arguments: { type: 'object', description: '目标工具定义的 JSON 参数', additionalProperties: true },
        },
        required: ['tool'],
        execute: async ({ tool, arguments: args = {} } = {}) => {
          if (typeof tool !== 'string' || !/^phone_[a-z0-9_]{1,80}$/.test(tool)) return { ok: false, message: '手机工具名无效' }
          if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length > 100 || JSON.stringify(args).length > 256_000) return { ok: false, message: '手机工具参数必须是有限对象' }
          await refreshIfNeeded()
          const selected = manifest.find((t) => t.name === tool)
          if (!selected) return { ok: false, message: lastError || `未知手机工具：${tool}。可用工具请先调用 phone_control_help。` }
          const ownerQQ = String(api.config().ownerQQ || '')
          try {
            let bridgeArgs = args
            let inboundFileId = ''
            if (tool === 'phone_files' && args.action === 'upload' && !String(args.file_id || '').trim()) {
              const index = args.attachment_index ?? 0
              if (!Number.isSafeInteger(index) || index < 0 || index >= currentAttachments.length
                || Date.now() - currentAttachmentsAt > 180_000) return { ok: false, message: '当前私聊没有可用的 QQ 文件附件' }
              inboundFileId = await uploadAttachment(currentAttachments[index])
              bridgeArgs = { ...args, attachment_index: 0 }
            }
            const out = await request('invoke', {
              action: 'tool', name: selected.name, arguments: bridgeArgs, actor: ownerQQ, kind: 'private', conversation_id: ownerQQ,
              ...(inboundFileId ? { inbound_file_id: inboundFileId } : {}),
            })
            const images = Array.isArray(out?.result?.content) ? out.result.content.filter((item) => item?.type === 'image'
              && /^image\/(png|jpeg|webp|gif)$/.test(item.mediaType)
              && item.data?.encoding === 'base64' && typeof item.data.data === 'string'
              && item.data.data.length <= 1_400_000 && /^[A-Za-z0-9+/]+={0,2}$/.test(item.data.data)) : []
            for (const image of images) {
              try { await api.core.hub?.sendSegments?.(chat.chatId, [{ type: 'image', data: { file: `base64://${image.data.data}` } }], '[手机控制图片]') }
              catch (error) { api.log?.warn?.('手机图片发送失败：', safeError(error)) }
            }
            const sent = Array.isArray(out?.sent) ? out.sent : []
            const transport = out?.transport && typeof out.transport === 'object'
              ? { ...out.transport } : { inbound_attachments: 'unsupported', sent_attachments: 'unsupported' }
            if (args.send_to_chat === true && ((tool === 'phone_files' && args.action === 'download')
              || (tool === 'phone_record_media' && args.action === 'stop'))) {
              try {
                const result = typeof out?.result === 'string' ? JSON.parse(out.result) : out?.result
                if (typeof result?.file_id === 'string') {
                  const file = await downloadRemoteFile(result.file_id, result.sha256)
                  await api.sendFile(chat.chatId, `base64://${file.data.toString('base64')}`, file.name)
                  transport.sent_attachments = 'delivered'
                }
              } catch (error) {
                transport.sent_attachments = 'unsupported'
                transport.sent_attachment_reason = safeError(error)
                sent.push({ text: `手机文件发送失败：${safeError(error)}` })
              }
            }
            return { ok: true, result: out?.result, sent, transport }
          } catch (error) { return { ok: false, message: safeError(error) } }
        },
      })]
    })
    const refreshIfNeeded = async () => { if (!manifest.length) await refresh() }

    api.tool(({ chat }) => {
      if (!ownerChat(chat)) return []
      return [defineTool({
        name: 'phone_control_help',
        description: '读取原版 AstrBot Phone Control 提供的全部手机工具、说明和 JSON 参数结构。',
        properties: {},
        execute: async () => {
          await refreshIfNeeded()
          return manifest.length
            ? { ok: true, tools: manifest.map(({ name, description, parameters }) => ({ name, description, parameters })) }
            : { ok: false, message: lastError || 'Bridge 工具清单暂不可用' }
        },
      })]
    })

    api.command({
      name: 'phone', aliases: ['手机'], desc: '调用原版手机控制命令：/phone help|status|browse|task|network|wg|traffic|verify|stop',
      run: async (arg, msg) => {
        if (msg.kind !== 'private' || !api.isOwner(msg.userId)) return '手机控制仅在主人私聊中开放。'
        try {
          const ownerQQ = String(api.config().ownerQQ || '')
          const out = await request('invoke', { action: 'command', command: String(arg || 'help'), actor: ownerQQ, kind: 'private', conversation_id: ownerQQ })
          const sent = out?.result?.sent || []
          return sent.map((item) => typeof item === 'string' ? item : JSON.stringify(item)).join('\n') || '手机命令已执行。'
        } catch (error) { return `手机 Bridge 调用失败：${safeError(error)}` }
      },
    })
    api.route('/phone-control/status', async () => ({ ok: true, enabled: true, connected: manifest.length > 0, toolCount: manifest.length, error: lastError }))
    const readDashboard = (file) => {
      const nested = join(api.dir, 'dashboard', file)
      return readFileSync(existsSync(nested) ? nested : join(api.dir, file))
    }
    const dashboardShell = readDashboard('index.html').toString('utf8')
      .replace('href="./style.css"', 'href="dashboard/style.css"')
      .replace('src="./graph.js"', 'src="dashboard/graph.js"')
      .replace('src="./app.js"', 'src="dashboard/app.js"')
      .replace('</head>', `<script>
      const dashboardBase=location.pathname.replace(/\\/dashboard$/, '');
      window.AstrBotPluginView={ready:async()=>({pluginName:'aurabot-phone-control'}),apiGet:async(path,params={})=>{
        const q=new URLSearchParams({path,query:JSON.stringify(params)});const r=await fetch(dashboardBase+'/dashboard-proxy?'+q);
        const d=await r.json();if(!r.ok||d?.ok===false)throw new Error(d.message||'Dashboard 请求失败');return d;
      },apiPost:async(path,body={})=>{const r=await fetch(dashboardBase+'/dashboard-proxy',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path,body})});const d=await r.json();if(!r.ok||d?.ok===false)throw new Error(d.message||'Dashboard 请求失败');return d;}};
      </script></head>`)
    for (const [path, file, type] of [
      ['/phone-control/dashboard', 'index.html', 'text/html; charset=utf-8'],
      ['/phone-control/dashboard/app.js', 'app.js', 'text/javascript; charset=utf-8'],
      ['/phone-control/dashboard/graph.js', 'graph.js', 'text/javascript; charset=utf-8'],
      ['/phone-control/dashboard/style.css', 'style.css', 'text/css; charset=utf-8'],
    ]) api.route(path, async (req, res) => {
      if (!sameOrigin(req)) return api.core.http.send(res, 403, '', type)
      return api.core.http.send(res, 200, file === 'index.html' ? dashboardShell : readDashboard(file), type)
    })
    api.route('/phone-control/dashboard-proxy', async (req) => {
      if (!sameOrigin(req)) return { ok: false, message: '请从 Aurabot 当前页面操作' }
      const body = req?.method === 'POST' ? await api.core.http.body(req) : {}
      if (!body || typeof body !== 'object' || Array.isArray(body) || JSON.stringify(body).length > 256_000) return { ok: false, message: 'Dashboard 请求格式无效或超出大小上限' }
      const path = String(body.path || req?.query?.path || '')
      const method = req?.method === 'POST' ? 'POST' : 'GET'
      let query = {}
      if (method === 'GET') {
        try { query = JSON.parse(String(req?.query?.query || '{}')) }
        catch { return { ok: false, message: 'Dashboard 查询参数格式无效' } }
        if (!query || typeof query !== 'object' || Array.isArray(query)) return { ok: false, message: 'Dashboard 查询参数必须是对象' }
      }
      if (!DASHBOARD_ROUTES.has(path)) return { ok: false, message: '未知 Dashboard 接口' }
      try { return await request(path, method === 'POST' ? (body.body || {}) : undefined, method, query) }
      catch (error) { return { ok: false, message: safeError(error) } }
    })
    api.route('/phone-control/tools', async () => { await refreshIfNeeded(); return { ok: manifest.length > 0, tools: manifest, error: lastError } })
    api.route('/phone-control/invoke', async (req) => {
      if (!sameOrigin(req)) return { ok: false, message: '请从 Aurabot 当前页面操作' }
      if (req?.method !== 'POST') return { ok: false, message: '请使用 POST 请求' }
      const body = await api.core.http.body(req)
      await refreshIfNeeded()
      const selected = manifest.find((item) => item.name === body?.tool)
      if (!selected) return { ok: false, message: lastError || '手机工具不存在' }
      if (!body.arguments || typeof body.arguments !== 'object' || Array.isArray(body.arguments)) return { ok: false, message: '参数必须是 JSON 对象' }
      try { return { ok: true, ...(await request('invoke', { action: 'tool', name: selected.name, arguments: body.arguments, actor: String(api.config().ownerQQ || ''), kind: 'private', conversation_id: String(api.config().ownerQQ || '') })) } }
      catch (error) { return { ok: false, message: safeError(error) } }
    })
    api.route('/phone-control/command', async (req) => {
      if (!sameOrigin(req)) return { ok: false, message: '请从 Aurabot 当前页面操作' }
      if (req?.method !== 'POST') return { ok: false, message: '请使用 POST 请求' }
      const body = await api.core.http.body(req)
      try { return { ok: true, ...(await request('invoke', { action: 'command', command: String(body?.command || 'help'), actor: String(api.config().ownerQQ || ''), kind: 'private', conversation_id: String(api.config().ownerQQ || '') })) } }
      catch (error) { return { ok: false, message: safeError(error) } }
    })
    api.command({ name: 'phone-bridge', desc: '检查手机控制 Bridge 状态', run: () => `Bridge ${manifest.length ? `已连接（${manifest.length} 个工具）` : `未连接：${lastError || '等待配置'}`}` })
    return { get tools() { return manifest }, get error() { return lastError } }
  },
}
