import { randomUUID } from 'node:crypto'

const PASSPORT = 'https://passport.baidu.com'
const TIEBA = 'https://tieba.baidu.com'
const ERROR = '贴吧登录请求失败，请重试'
const TTL = 120_000
const TIMEOUT = 20_000
const UNICAST_TIMEOUT = Symbol('unicast-timeout')
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const credential = (value) => typeof value === 'string' && /^[A-Za-z0-9_~+./=-]{1,4096}$/.test(value)
const publicAccount = (account) => ({ loggedIn: Boolean(account?.bduss), username: typeof account?.username === 'string' ? account.username.slice(0, 256) : '' })

// Parse data only: complete JSON/JSONP envelopes, never executable JavaScript.
function envelope(text) {
  let body = String(text).trim()
  if (body.length > 1_000_000) throw new Error(ERROR)
  if (!/^[{"']/.test(body)) {
    const match = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(([\s\S]*)\)\s*;?$/.exec(body)
    if (!match) throw new Error(ERROR)
    body = match[1].trim()
  }
  return body
}

function parse(text, fallback = false) {
  let body = envelope(text)
  try {
    let data = JSON.parse(body)
    if (typeof data === 'string') data = JSON.parse(data)
    if (object(data)) return data
  } catch {}
  if (!fallback) throw new Error(ERROR)
  body = body.replace(/\\&/g, '&')
  // Convert quoted string tokens, not apostrophes inside double-quoted strings.
  try {
    const normalized = body.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (token) => {
      if (token[0] === '"') return token
      let json = '"'
      for (let i = 1; i < token.length - 1; i++) {
        const char = token[i]
        if (char === '\\') {
          const next = token[++i]
          json += next === "'" ? "'" : `\\${next}`
        } else json += char === '"' ? '\\"' : char
      }
      return JSON.stringify(JSON.parse(`${json}"`))
    })
    const data = JSON.parse(normalized)
    if (object(data)) return data
  } catch {}
  // Legacy replies may contain broken stokenList JSON/entities: extract only known fields.
  if (!body.startsWith('{') || !body.endsWith('}')) throw new Error(ERROR)
  const field = (key) => {
    const match = new RegExp(`(?:"${key}"|'${key}')\\s*:\\s*(?:"((?:\\\\.|[^"\\\\])*)"|'((?:\\\\.|[^'\\\\])*)'|(-?\\d+)(?=\\s*[,}]))`).exec(body)
    if (!match) return ''
    if (match[1] !== undefined) { try { return JSON.parse(`"${match[1]}"`) } catch { return '' } }
    return match[2] ?? match[3] ?? ''
  }
  const code = field('code')
  if (!code) throw new Error(ERROR)
  return { code, data: { session: { bduss: field('bduss'), stoken: field('stoken'), ptoken: field('ptoken') }, user: { username: field('username'), userId: field('userId'), displayName: field('displayName') } } }
}

function imageUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) throw new Error(ERROR)
  const raw = value.startsWith('//') ? `https:${value}` : /^[\w.-]+\//.test(value) ? `https://${value}` : value
  const url = new URL(raw)
  if (url.protocol === 'http:') url.protocol = 'https:'
  // Explicit official QR hosts only; neither arbitrary subdomains nor suffix matches.
  if (url.protocol !== 'https:' || !['passport.baidu.com', 'passport.bdimg.com', 'ss0.bdstatic.com', 'ss1.bdstatic.com', 'ss2.bdstatic.com'].includes(url.hostname) || url.username || url.password || url.port) throw new Error(ERROR)
  return url.href
}

function cookieHeader(headers) {
  let values = []
  try { values = headers?.getSetCookie?.() || [] } catch {}
  if (!values.length) {
    const combined = headers?.get?.('set-cookie') || ''
    values = combined ? combined.split(/,(?=\s*[^;,=\s]+=)/) : []
  }
  return [...new Set(values.map((value) => String(value).split(';', 1)[0].trim())
    .filter((value) => value.length <= 4096 && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[\x21-\x3A\x3C-\x7E]+$/.test(value)))].join('; ').slice(0, 8192)
}

export function createTiebaLogin({ getAccount, saveAccount, getUserAgent = () => 'Mozilla/5.0', fetchImpl = globalThis.fetch }) {
  if (typeof getAccount !== 'function' || typeof saveAccount !== 'function' || typeof fetchImpl !== 'function') throw new Error(ERROR)
  let disposed = false, generation = 0, session = null, inFlight = null, expiryTimer = null
  const controllers = new Set()
  const check = (version) => { if (disposed || version !== generation) throw new Error(ERROR) }
  function invalidate() {
    generation++
    session = null
    inFlight = null
    clearTimeout(expiryTimer)
    for (const controller of controllers) controller.abort()
    controllers.clear()
  }
  function expire() {
    if (session) session.expired = true
    invalidate()
  }
  async function request(base, path, params = {}, account, extra = {}) {
    const url = new URL(path, base)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    const controller = new AbortController()
    controllers.add(controller)
    let timer, timedOut = false
    try {
      const userAgent = getUserAgent()
      const headers = { 'User-Agent': typeof userAgent === 'string' && userAgent.trim() && /^[\x20-\x7e]{1,1024}$/.test(userAgent) ? userAgent : 'Mozilla/5.0', Accept: 'application/json, text/plain, */*' }
      if (account) {
        if (!credential(account.bduss) || (account.stoken && !credential(account.stoken))) throw new Error(ERROR)
        headers.Cookie = `BDUSS=${account.bduss}${account.stoken ? `; STOKEN=${account.stoken}` : ''}`
      }
      if (extra.cookie) headers.Cookie = [headers.Cookie, extra.cookie].filter(Boolean).join('; ')
      return await Promise.race([
        (async () => {
          const response = await fetchImpl(url.href, { method: 'GET', headers, redirect: 'error', signal: controller.signal })
          if (!response.ok) throw new Error(ERROR)
          const cookies = extra.captureCookies ? cookieHeader(response.headers) : ''
          const text = await response.text()
          if (text.length > 1_000_000) throw new Error(ERROR)
          return extra.captureCookies ? { text, cookies } : text
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error(ERROR)) }, TIMEOUT) }),
      ])
    } catch {
      const error = new Error(ERROR)
      if (timedOut && base === PASSPORT && path === '/channel/unicast') error[UNICAST_TIMEOUT] = true
      throw error
    }
    finally { clearTimeout(timer); controllers.delete(controller) }
  }
  async function info(account) {
    try {
      const data = parse(await request(TIEBA, '/mo/q/sync', { client_type: '2', back: '0' }, account))
      const user = data?.data?.user
      if (String(data.no) === '0' && object(user)) return { uid: String(user.id || user.uid || ''), username: String(user.user_name || user.name || ''), display_name: String(user.user_name || user.name || '') }
    } catch {}
    return {}
  }
  async function persist(account, version) {
    check(version)
    await saveAccount(account)
    check(version)
    return publicAccount(account)
  }
  async function start() {
    if (disposed) throw new Error(ERROR)
    invalidate()
    const version = generation
    const gid = randomUUID().replaceAll('-', '').toUpperCase()
    const callback = `tangram_guid${Date.now()}`
    try {
      const qrResponse = await request(PASSPORT, '/v2/api/getqrcode', { lp: 'pc', qrloginfrom: 'pc', gid, callback, apiver: 'v3', tt: String(Date.now()), tpl: 'mn', _: String(Date.now()) }, undefined, { captureCookies: true })
      const data = parse(qrResponse.text)
      check(version)
      if (typeof data.sign !== 'string' || !data.sign || data.sign.length > 4096 || /[\r\n]/.test(data.sign)) throw new Error(ERROR)
      const imgurl = imageUrl(data.imgurl)
      const expiresAt = Date.now() + TTL
      const sessionId = randomUUID()
      session = { id: sessionId, sign: data.sign, gid, callback, imgurl, cookies: qrResponse.cookies, expiresAt }
      expiryTimer = setTimeout(() => { if (generation === version) expire() }, TTL)
      expiryTimer.unref?.()
      return { ok: true, imgurl, expiresAt, sessionId }
    } catch { throw new Error(ERROR) }
  }
  async function pollOnce(current, version) {
    try {
      const data = parse(await request(PASSPORT, '/channel/unicast', { channel_id: current.sign, tpl: 'mn', gid: current.gid, callback: current.callback, apiver: 'v3', tt: String(Date.now()), _: String(Date.now()) }, undefined, { cookie: current.cookies }))
      check(version)
      if (Date.now() >= current.expiresAt) { expire(); return { ok: true, status: 'expired' } }
      const errno = data.errno ?? data.errInfo?.no
      if (String(errno) !== '0') return { ok: true, status: 'waiting' }
      if (!data.channel_v) return { ok: true, status: 'waiting' }
      let payload
      try { payload = typeof data.channel_v === 'string' ? JSON.parse(data.channel_v) : data.channel_v } catch { return { ok: true, status: 'scanned' } }
      if (!object(payload)) return { ok: true, status: 'waiting' }
      if (!payload.v) return { ok: true, status: String(payload.status) === '1' ? 'scanned' : 'waiting' }
      if (!credential(payload.v)) throw new Error(ERROR)
      const login = parse(await request(PASSPORT, '/v3/login/main/qrbdusslogin', { bduss: payload.v }, undefined, { cookie: current.cookies }), true)
      check(version)
      const state = login.data?.session || {}, user = login.data?.user || {}
      if (String(login.code) !== '110000' && !(String(login.errInfo?.no) === '0' && state.bduss)) throw new Error(ERROR)
      const account = { bduss: state.bduss || payload.v, stoken: state.stoken || '', ptoken: state.ptoken || '', uid: String(user.userId || ''), username: String(user.username || ''), display_name: String(user.displayName || user.display_name || ''), source: 'qrcode', logged_at: Date.now() / 1000 }
      if (![account.bduss, account.stoken || 'x', account.ptoken || 'x'].every(credential)) throw new Error(ERROR)
      if (!account.username && !account.uid) Object.assign(account, await info(account))
      check(version)
      if (Date.now() >= current.expiresAt) { expire(); return { ok: true, status: 'expired' } }
      const sanitized = await persist(account, version)
      session = null
      clearTimeout(expiryTimer)
      return { ok: true, status: 'success', account: sanitized }
    } catch (error) {
      if (current.expired && !disposed) return { ok: true, status: 'expired' }
      if (error?.[UNICAST_TIMEOUT]) {
        check(version)
        if (Date.now() >= current.expiresAt) { expire(); return { ok: true, status: 'expired' } }
        return { ok: true, status: 'waiting' }
      }
      throw new Error(ERROR)
    }
  }
  async function image(sessionId) {
    if (disposed || !session || session.id !== sessionId || Date.now() >= session.expiresAt) throw new Error(ERROR)
    const version = generation
    let url = new URL(session.imgurl)
    const controller = new AbortController()
    controllers.add(controller)
    let timer
    try {
      const response = await Promise.race([
        (async () => {
          for (let redirects = 0; redirects <= 3; redirects++) {
            const userAgent = getUserAgent()
            const headers = { 'User-Agent': typeof userAgent === 'string' && userAgent.trim() && /^[\x20-\x7e]{1,1024}$/.test(userAgent) ? userAgent : 'Mozilla/5.0', Accept: 'image/png,image/jpeg,image/webp,image/gif' }
            if (session.cookies && url.hostname === 'passport.baidu.com') headers.Cookie = session.cookies
            const result = await fetchImpl(url.href, { method: 'GET', headers, redirect: 'manual', signal: controller.signal })
            if ([301, 302, 303, 307, 308].includes(result.status)) {
              if (redirects === 3) throw new Error(ERROR)
              const location = result.headers?.get?.('location')
              if (!location) throw new Error(ERROR)
              url = new URL(imageUrl(new URL(location, url).href))
              continue
            }
            if (!result.ok) throw new Error(ERROR)
            const contentType = String(result.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase()
            if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(contentType)) throw new Error(ERROR)
            const lengthHeader = result.headers?.get?.('content-length')
            const declaredSize = lengthHeader == null ? NaN : Number(lengthHeader)
            if (lengthHeader != null && (!Number.isFinite(declaredSize) || declaredSize <= 0 || declaredSize > 512 * 1024)) throw new Error(ERROR)
            let buffer
            if (result.body?.getReader) {
              const reader = result.body.getReader(), chunks = []
              let size = 0
              while (true) {
                const { done, value } = await reader.read()
                if (done) break
                size += value.byteLength
                if (size > 512 * 1024) { await reader.cancel(); throw new Error(ERROR) }
                chunks.push(Buffer.from(value))
              }
              buffer = Buffer.concat(chunks, size)
            } else {
              if (!Number.isFinite(declaredSize) || typeof result.arrayBuffer !== 'function') throw new Error(ERROR)
              buffer = Buffer.from(await result.arrayBuffer())
            }
            if (!buffer.length || buffer.length > 512 * 1024 || Number.isFinite(declaredSize) && buffer.length !== declaredSize) throw new Error(ERROR)
            const valid = contentType === 'image/png' ? buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
              : contentType === 'image/jpeg' ? buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255
              : contentType === 'image/gif' ? /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString())
              : buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP'
            if (!valid) throw new Error(ERROR)
            return { contentType, buffer }
          }
          throw new Error(ERROR)
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error(ERROR)) }, TIMEOUT) }),
      ])
      check(version)
      return response
    } catch { throw new Error(ERROR) }
    finally { clearTimeout(timer); controllers.delete(controller) }
  }
  function poll(sessionId) {
    if (disposed) return Promise.reject(new Error(ERROR))
    if (session && Date.now() >= session.expiresAt) expire()
    if (sessionId !== undefined && (!session || session.id !== sessionId)) return Promise.resolve({ ok: true, status: 'expired' })
    if (inFlight) return inFlight
    if (!session) return Promise.resolve().then(async () => {
      const version = generation
      try { const account = await getAccount(); check(version); return account?.bduss ? { ok: true, status: 'success', account: publicAccount(account) } : { ok: true, status: 'expired' } } catch { throw new Error(ERROR) }
    })
    const version = generation
    const promise = pollOnce(session, version).finally(() => { if (inFlight === promise) inFlight = null })
    inFlight = promise
    return promise
  }
  async function manual(bduss) {
    if (disposed || !credential(bduss)) throw new Error(ERROR)
    invalidate()
    const version = generation
    const account = { bduss, stoken: '', ptoken: '', uid: '', username: '', display_name: '', source: 'manual', logged_at: Date.now() / 1000 }
    Object.assign(account, await info(account))
    try { return { ok: true, account: await persist(account, version) } } catch { throw new Error(ERROR) }
  }
  async function logout() {
    if (disposed) throw new Error(ERROR)
    invalidate()
    try { return { ok: true, account: await persist({}, generation) } } catch { throw new Error(ERROR) }
  }
  function cancel(sessionId) {
    if (!disposed && session && session.id === sessionId) invalidate()
    return { ok: true }
  }
  function dispose() { disposed = true; invalidate() }
  return { start, image, poll, manual, logout, cancel, dispose }
}
