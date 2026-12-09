import { lookup } from 'node:dns/promises'
import type { Outbound, SendReceipt } from '../types.ts'
import { OwnerReadOnlyError } from './contract.ts'
import { SCRIPTS } from './dom/scripts.ts'

export interface ImSendVerdict {
  ok: boolean
  httpStatus: number
  outerCode: number
  outerMessage: string
  logId: string
  hasSendBody: boolean
  serverMessageId: string
  sendStatus: number
  sendStatusName: string
  checkCode: number
  checkMessage: string
  isAsyncSend: boolean
}

const SEND_STATUS_NAMES: Record<number, string> = {
  0: 'SEND_SUCCEED',
  1: 'USER_NOT_IN_CONVERSATION',
  2: 'CHECK_CONV_NOT_PASS',
  3: 'CHECK_MSG_NOT_PASS',
  4: 'CHECK_MSG_NOT_PASS_BUT_SELF_VISIBLE',
  5: 'USER_HAS_BEEN_BLOCKED',
  6: 'CHECK_SUB_CONV_STATUS_ERROR',
  7: 'CHECK_CONVERSATION_NOT_FOUND',
}

interface PbField {
  field: number
  wire: number
  value: bigint | Uint8Array
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } | undefined {
  let result = 0n
  let shift = 0n
  let pos = offset
  while (pos < buf.length && shift <= 63n) {
    const b = buf[pos++]
    result |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return { value: result, next: pos }
    shift += 7n
  }
  return undefined
}

function parsePbFields(buf: Uint8Array): PbField[] {
  const out: PbField[] = []
  let pos = 0
  while (pos < buf.length) {
    const tag = readVarint(buf, pos)
    if (!tag) break
    pos = tag.next
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (wire === 0) {
      const v = readVarint(buf, pos)
      if (!v) break
      out.push({ field, wire, value: v.value })
      pos = v.next
    } else if (wire === 1) {
      if (pos + 8 > buf.length) break
      out.push({ field, wire, value: buf.subarray(pos, pos + 8) })
      pos += 8
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      if (!len) break
      const n = Number(len.value)
      pos = len.next
      if (n < 0 || pos + n > buf.length) break
      out.push({ field, wire, value: buf.subarray(pos, pos + n) })
      pos += n
    } else if (wire === 5) {
      if (pos + 4 > buf.length) break
      out.push({ field, wire, value: buf.subarray(pos, pos + 4) })
      pos += 4
    } else {
      break
    }
  }
  return out
}

function toSignedNumber(v: bigint): number {
  const masked = v & 0xffffffffffffffffn
  const signed = masked >= 0x8000000000000000n ? masked - 0x10000000000000000n : masked
  return Number(signed)
}

function utf8(v: bigint | Uint8Array): string {
  if (v instanceof Uint8Array) return new TextDecoder('utf-8').decode(v)
  return ''
}

/**
 * 纯 TypeScript 解码字节跳动 IM `/v1/message/send` Protobuf 响应（与 im_proto.proto 对齐）。
 * 绝不只看外层 error_desc == "OK"，必须核验内层 body.send_message_body（字段 100）。
 */
export function decodeImSendResponse(raw: Uint8Array, httpStatus = 200): ImSendVerdict {
  let outerCode = 0
  let outerMessage = ''
  let logId = ''
  let bodyBytes: Uint8Array | undefined

  for (const f of parsePbFields(raw)) {
    if (f.field === 3 && f.wire === 0 && typeof f.value === 'bigint') outerCode = toSignedNumber(f.value)
    else if (f.field === 4 && f.wire === 2) outerMessage = utf8(f.value)
    else if (f.field === 6 && f.wire === 2 && f.value instanceof Uint8Array) bodyBytes = f.value
    else if (f.field === 7 && f.wire === 2) logId = utf8(f.value)
  }

  let smbBytes: Uint8Array | undefined
  if (bodyBytes) {
    for (const f of parsePbFields(bodyBytes)) {
      if (f.field === 100 && f.wire === 2 && f.value instanceof Uint8Array) {
        smbBytes = f.value
        break
      }
    }
  }

  const hasSendBody = Boolean(smbBytes)
  let serverMessageId = ''
  let sendStatus = 0
  let checkCode = 0
  let checkMessage = ''
  let isAsyncSend = false

  if (smbBytes) {
    for (const f of parsePbFields(smbBytes)) {
      if (f.field === 1 && f.wire === 0 && typeof f.value === 'bigint') {
        if (f.value > 0n) serverMessageId = f.value.toString()
      } else if (f.field === 3 && f.wire === 0 && typeof f.value === 'bigint') {
        sendStatus = toSignedNumber(f.value)
      } else if (f.field === 5 && f.wire === 0 && typeof f.value === 'bigint') {
        checkCode = toSignedNumber(f.value)
      } else if (f.field === 6 && f.wire === 2) {
        checkMessage = utf8(f.value)
      } else if (f.field === 8 && f.wire === 0 && typeof f.value === 'bigint') {
        isAsyncSend = f.value !== 0n
      }
    }
  }

  const outerOk = httpStatus === 200 && outerCode === 0 && outerMessage === 'OK'
  const innerOk = hasSendBody && sendStatus === 0 && checkCode === 0 && (Boolean(serverMessageId) || isAsyncSend)
  return {
    ok: outerOk && innerOk,
    httpStatus,
    outerCode,
    outerMessage,
    logId,
    hasSendBody,
    serverMessageId,
    sendStatus,
    sendStatusName: SEND_STATUS_NAMES[sendStatus] ?? `STATUS_${sendStatus}`,
    checkCode,
    checkMessage,
    isAsyncSend,
  }
}

export interface CdpImFallbackOptions {
  /** 仅允许 avatar 使用（D2：owner 严格只读） */
  role: 'owner' | 'avatar'
  /** Chrome CDP HTTP 端点（如 http://browser-avatar:9222） */
  cdpEndpoint: string
  /** 单次发送超时（毫秒，默认 20_000） */
  timeoutMs?: number
  now?: () => number
  log?: (msg: string) => void
}

export interface FallbackSender {
  send(out: Outbound, operationId: string): Promise<SendReceipt>
}

interface CdpTarget {
  type?: string
  url?: string
  webSocketDebuggerUrl?: string
}

async function resolveCdpBaseUrl(rawEndpoint: string): Promise<{ baseUrl: string; ipHost: string }> {
  const u = new URL(rawEndpoint)
  const port = u.port || (u.protocol === 'https:' ? '443' : '80')
  const isIpOrLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)
  const ipHost = isIpOrLocal ? u.hostname : (await lookup(u.hostname)).address
  return { baseUrl: `${u.protocol}//${ipHost}:${port}`, ipHost }
}

class RawCdpSession {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>()
  private listeners = new Set<(method: string, params: Record<string, unknown>) => void>()

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number
          result?: Record<string, unknown>
          error?: { message?: string }
          method?: string
          params?: Record<string, unknown>
        }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id)
          if (entry) {
            this.pending.delete(msg.id)
            if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'))
            else entry.resolve(msg.result ?? {})
          }
          return
        }
        if (msg.method) {
          for (const fn of this.listeners) fn(msg.method, msg.params ?? {})
        }
      } catch {
        // 忽略异常帧
      }
    })
    ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) entry.reject(new Error('CDP websocket closed'))
      this.pending.clear()
    })
  }

  static async open(wsUrl: string, timeoutMs = 8_000): Promise<RawCdpSession> {
    const ws = new WebSocket(wsUrl)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        reject(new Error('CDP websocket connect timeout'))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(t)
        resolve()
      }, { once: true })
      ws.addEventListener('error', () => {
        clearTimeout(t)
        reject(new Error('CDP websocket connect error'))
      }, { once: true })
    })
    return new RawCdpSession(ws)
  }

  call(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(t)
          reject(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  onEvent(fn: (method: string, params: Record<string, unknown>) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  async evalJson<T = Record<string, unknown>>(expression: string): Promise<T> {
    const res = await this.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    const exc = res.exceptionDetails as { text?: string } | undefined
    if (exc) throw new Error(exc.text || 'Runtime.evaluate exception')
    const val = (res.result as { value?: unknown } | undefined)?.value
    if (typeof val === 'string') {
      try {
        return JSON.parse(val) as T
      } catch {
        return val as T
      }
    }
    return val as T
  }

  close(): void {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * 真实 Chrome CDP 私信/群聊兜底发送器：
 * - 当 dy-spider 遇到 `E_IM_RISK_8610` 或缺少群会话 ticket 时接管发送；
 * - 直接在已登录的 `dy-browser-avatar` 聊天窗口中切换精确会话并触发真实键鼠输入，
 *   同时通过 CDP Network 层解码 `/v1/message/send` 的真实 Protobuf 回包验证 `SEND_SUCCEED`。
 */
export function createCdpImFallbackSender(opts: CdpImFallbackOptions): FallbackSender {
  const now = opts.now ?? (() => Date.now())
  const timeoutMs = opts.timeoutMs ?? 20_000
  const log = opts.log ?? ((msg: string) => console.warn(msg))
  let queue: Promise<unknown> = Promise.resolve()

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn)
    queue = next.catch(() => {})
    return next
  }

  const sendOnce = async (out: Outbound): Promise<SendReceipt> => {
    if (opts.role === 'owner') throw new OwnerReadOnlyError()
    if (out.target.kind !== 'dm' && out.target.kind !== 'group') {
      return { status: 'failed', code: 'E_FALLBACK_UNSUPPORTED_TARGET', at: now() }
    }
    const targetConvId = out.target.kind === 'dm' ? out.target.conversationId : out.target.groupId
    if (!targetConvId) {
      return { status: 'failed', code: 'E_BAD_TARGET', at: now() }
    }

    let cdp: RawCdpSession | undefined
    try {
      const { baseUrl, ipHost } = await resolveCdpBaseUrl(opts.cdpEndpoint)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5_000)
      let targets: CdpTarget[]
      try {
        const res = await fetch(`${baseUrl}/json`, { signal: controller.signal })
        if (!res.ok) return { status: 'failed', code: 'E_BROWSER_UNREACHABLE', at: now() }
        targets = (await res.json()) as CdpTarget[]
      } finally {
        clearTimeout(timer)
      }

      const pageTarget =
        targets.find((t) => t.type === 'page' && (t.url || '').includes('douyin.com/chat')) ||
        targets.find((t) => t.type === 'page' && (t.url || '').includes('douyin.com')) ||
        targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (!pageTarget?.webSocketDebuggerUrl) {
        return { status: 'failed', code: 'E_BROWSER_NO_PAGE', at: now() }
      }

      const wsUrl = pageTarget.webSocketDebuggerUrl
        .replace('://localhost:', `://${ipHost}:`)
        .replace('://127.0.0.1:', `://${ipHost}:`)
      cdp = await RawCdpSession.open(wsUrl, 6_000)

      // 1. 先清理残留的文件发送确认弹窗（避免遮罩挡住输入框点击）
      const dismissStaleModal = async () => {
        const cancelPt = await cdp!.evalJson<{ x: number; y: number } | null>(`(() => {
          const box = document.querySelector('.MsgInputSendFileModalbox, .semi-modal-content');
          if (!box) return null;
          const r = box.getBoundingClientRect();
          if (r.width < 20 || r.height < 20) return null;
          const btns = [...box.querySelectorAll('button, [role="button"], span, div')];
          const cancel = btns.find(el => el.children.length === 0 && /^取消$/.test((el.innerText || '').trim()));
          const target = cancel || box.querySelector('.semi-modal-close');
          if (!target) return null;
          const br = target.getBoundingClientRect();
          return br.width > 0 && br.height > 0 ? { x: br.left + br.width / 2, y: br.top + br.height / 2 } : null;
        })()`).catch(() => null)
        if (cancelPt) {
          await cdp!.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: cancelPt.x, y: cancelPt.y, button: 'left', clickCount: 1 })
          await cdp!.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cancelPt.x, y: cancelPt.y, button: 'left', clickCount: 1 })
          await sleep(250)
        }
      }
      await dismissStaleModal()

      // 2. 确保当前页面打开并渲染了目标会话
      const readState = async () =>
        cdp!.evalJson<{
          url: string
          hasConvStore: boolean
          curConvId: string
          renderedCid: string
          inputRect: { x: number; y: number } | null
          inputText: string
        }>(`(() => {
          const editor = document.querySelector('.messageEditorinputArea') || document.querySelector('[data-e2e="chat-input"]') || document.querySelector('[contenteditable="true"]');
          let renderedCid = '';
          if (editor) {
            let fiber = editor[Object.keys(editor).find(k => k.startsWith('__reactFiber$'))];
            for (let depth = 0; fiber && depth < 30; depth++, fiber = fiber.return) {
              const c = fiber.memoizedProps && (fiber.memoizedProps.curConversation || fiber.memoizedProps.conversation);
              if (c && typeof c.id === 'string') { renderedCid = c.id; break; }
            }
          }
          const rect = editor ? editor.getBoundingClientRect() : null;
          const visible = Boolean(rect && rect.width > 10 && rect.height > 10);
          return {
            url: location.href,
            hasConvStore: Boolean(window.conversationStore),
            curConvId: (window.conversationStore && window.conversationStore.curConversationId) || '',
            renderedCid,
            inputRect: visible ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null,
            inputText: editor ? (editor.innerText || editor.value || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim() : '',
          };
        })()`)

      const isTargetReady = (s: Awaited<ReturnType<typeof readState>>) =>
        s.curConvId === targetConvId && s.renderedCid === targetConvId && Boolean(s.inputRect)

      let state = await readState()
      if (!isTargetReady(state)) {
        // 优先直接通过内存 store 切换（无需整页刷新，支持抽屉和 /chat）
        if (state.hasConvStore) {
          await cdp.evalJson(`(() => {
            try {
              if (window.conversationStore && typeof window.conversationStore.setCurConversation === 'function') {
                window.conversationStore.setCurConversation(${JSON.stringify(targetConvId)});
              }
            } catch {}
            return true;
          })()`).catch(() => {})
          for (let i = 0; i < 15; i++) {
            await sleep(200)
            state = await readState()
            if (isTargetReady(state)) break
          }
        }

        // 若仍未渲染出编辑器（例如未打开私信抽屉），导航到 /chat 再切会话
        if (!isTargetReady(state)) {
          if (!/douyin\.com\/chat(?:[/?#]|$)/.test(state.url)) {
            await cdp.call('Page.navigate', { url: 'https://www.douyin.com/chat' })
            for (let i = 0; i < 30; i++) {
              await sleep(250)
              state = await readState()
              if (state.hasConvStore) break
            }
          }
          if (state.hasConvStore) {
            await cdp.evalJson(`(() => {
              try {
                if (window.conversationStore && typeof window.conversationStore.setCurConversation === 'function') {
                  window.conversationStore.setCurConversation(${JSON.stringify(targetConvId)});
                }
              } catch {}
              return true;
            })()`).catch(() => {})
            for (let i = 0; i < 15; i++) {
              await sleep(200)
              state = await readState()
              if (isTargetReady(state)) break
            }
          }
          // 兜底通过会话列表行点击切换
          if (!isTargetReady(state)) {
            const opened = await cdp.evalJson<{ ok?: boolean; clickPoint?: { x: number; y: number } }>(
              SCRIPTS.openConversationScript(targetConvId, true),
            ).catch(() => ({ ok: false }))
            if (opened?.ok && opened.clickPoint) {
              await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: opened.clickPoint.x, y: opened.clickPoint.y, button: 'left', clickCount: 1 })
              await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: opened.clickPoint.x, y: opened.clickPoint.y, button: 'left', clickCount: 1 })
              for (let i = 0; i < 15; i++) {
                await sleep(200)
                state = await readState()
                if (isTargetReady(state)) break
              }
            }
          }
        }
      }

      if (!isTargetReady(state) || !state.inputRect) {
        log(`[cdp-im-fallback] target not ready want=${targetConvId} cur=${state.curConvId} rendered=${state.renderedCid}`)
        return { status: 'failed', code: 'E_FALLBACK_TARGET_MISMATCH', at: now() }
      }
      if (state.inputText) {
        return { status: 'failed', code: 'E_INPUT_NOT_EMPTY', at: now() }
      }

      // 2. 开启 CDP Network 监听 `/v1/message/send` 真实 Protobuf 响应
      await cdp.call('Network.enable', {})

      const waitForSendVerdict = (
        trigger: () => Promise<void>,
        waitLimitMs = Math.min(timeoutMs, 18_000),
      ): Promise<{ verdict?: ImSendVerdict; timedOut?: boolean }> =>
        new Promise(async (resolve) => {
          const reqStatus = new Map<string, number>()
          const targetReqIds = new Set<string>()
          let settled = false
          const finish = (res: { verdict?: ImSendVerdict; timedOut?: boolean }) => {
            if (settled) return
            settled = true
            clearTimeout(t)
            unsub()
            resolve(res)
          }
          const t = setTimeout(() => finish({ timedOut: true }), waitLimitMs)
          const unsub = cdp!.onEvent(async (method, params) => {
            if (method === 'Network.requestWillBeSent') {
              const req = params.request as { method?: string; url?: string } | undefined
              if (req?.method === 'POST' && (req.url || '').includes('/v1/message/send')) {
                targetReqIds.add(String(params.requestId ?? ''))
              }
            } else if (method === 'Network.responseReceived') {
              const rid = String(params.requestId ?? '')
              if (targetReqIds.has(rid)) {
                const resp = params.response as { status?: number } | undefined
                reqStatus.set(rid, Number(resp?.status ?? 200))
              }
            } else if (method === 'Network.loadingFinished') {
              const rid = String(params.requestId ?? '')
              if (!targetReqIds.has(rid)) return
              try {
                const rb = await cdp!.call('Network.getResponseBody', { requestId: rid })
                const bodyStr = String(rb.body ?? '')
                const bytes = rb.base64Encoded
                  ? Uint8Array.from(Buffer.from(bodyStr, 'base64'))
                  : Uint8Array.from(Buffer.from(bodyStr, 'latin1'))
                const verdict = decodeImSendResponse(bytes, reqStatus.get(rid) ?? 200)
                finish({ verdict })
              } catch {
                // 等待超时归 uncertain
              }
            } else if (method === 'Network.loadingFailed') {
              const rid = String(params.requestId ?? '')
              if (targetReqIds.has(rid)) finish({ timedOut: true })
            }
          })
          try {
            await trigger()
          } catch {
            finish({ timedOut: true })
          }
        })

      let lastMessageId: string | undefined

      // 3. 若带图片/表情包/视频媒体，通过页面文件上传组件发送，并自动点击「发送（1）」确认弹窗
      if (out.media && (out.media.kind === 'image' || out.media.kind === 'sticker' || out.media.kind === 'video') && out.media.base64) {
        const isVideo = out.media.kind === 'video'
        const approxBytes = Math.floor((out.media.base64.length * 3) / 4)
        if (isVideo && approxBytes > 25 * 1024 * 1024) {
          return { status: 'failed', code: 'E_MEDIA_TOO_LARGE', at: now() }
        }
        const mime = isVideo
          ? out.media.mime || 'video/mp4'
          : out.media.mime || (out.media.gif ? 'image/gif' : 'image/png')
        const ext = isVideo ? 'mp4' : mime === 'image/gif' ? 'gif' : mime === 'image/jpeg' ? 'jpg' : 'png'
        const baseName = isVideo
          ? out.media.fileName || `video.${ext}`
          : (out.media.fileName || `sticker.${ext}`).replace(/\.webp$/i, '.png')
        let mediaDiag = 'init'
        const mediaWait = await waitForSendVerdict(async () => {
          const uploaded = await cdp!.evalJson<{ ok?: boolean; reason?: string; mime?: string; bytes?: number }>(`(async () => {
            const inp = document.querySelector('input[type="file"].semi-upload-hidden-input') || document.querySelector('input[type="file"]');
            if (!inp) return { ok: false, reason: 'file_input_not_found' };
            const bin = atob(${JSON.stringify(out.media!.base64)});
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            let finalBlob = new Blob([bytes], { type: ${JSON.stringify(mime)} });
            let finalMime = ${JSON.stringify(mime)};
            let finalName = ${JSON.stringify(baseName)};
            // 抖音 Web 上传框对 .webp 易被识别为普通文件或拒收，页内转 PNG 后作为图片发送
            if (!${JSON.stringify(isVideo)} && finalMime === 'image/webp') {
              try {
                const bmp = await createImageBitmap(finalBlob);
                const canvas = document.createElement('canvas');
                canvas.width = bmp.width;
                canvas.height = bmp.height;
                const ctx = canvas.getContext('2d');
                if (ctx) {
                  ctx.drawImage(bmp, 0, 0);
                  const pngBlob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
                  if (pngBlob) {
                    finalBlob = pngBlob;
                    finalMime = 'image/png';
                    if (!/\.png$/i.test(finalName)) finalName = finalName.replace(/\.[^.]+$/, '') + '.png';
                  }
                }
                bmp.close();
              } catch {}
            }
            const file = new File([finalBlob], finalName, { type: finalMime });
            const dt = new DataTransfer();
            dt.items.add(file);
            inp.files = dt.files;
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, mime: finalMime, bytes: finalBlob.size };
          })()`)
          if (!uploaded?.ok) throw new Error(uploaded?.reason || 'file_input_not_found')
          mediaDiag = `uploaded(${uploaded.mime},${uploaded.bytes}B)`

          // 抖音 Web 上传图片/视频后会弹出 .MsgInputSendFileModalbox 确认框，需等按钮可点并真实点击，确认弹窗消失
          const maxAttempts = isVideo ? 45 : 25
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            await sleep(isVideo ? 300 : 220)
            const confirmPt = await cdp!.evalJson<{ x: number; y: number; text: string } | null>(`(() => {
              const box = document.querySelector('.MsgInputSendFileModalbox, .semi-modal-content');
              if (!box) return null;
              const candidates = [
                ...box.querySelectorAll('button, [role="button"]'),
                ...box.querySelectorAll('.MsgInputSendFileModalbtns div, .MsgInputSendFileModalbtns span'),
              ];
              const hit = candidates.find(el => {
                if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
                const t = (el.innerText || '').trim();
                if (!/^发送(?:[（(]\d+[）)])?$/.test(t)) return false;
                const r = el.getBoundingClientRect();
                return r.width > 20 && r.height > 15;
              });
              if (!hit) return null;
              const r = hit.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (hit.innerText || '').trim() };
            })()`).catch(() => null)
            if (confirmPt) {
              const mx = confirmPt.x + (Math.random() - 0.5) * 6
              const my = confirmPt.y + (Math.random() - 0.5) * 4
              await cdp!.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y: my })
              await sleep(60 + Math.floor(Math.random() * 80))
              await cdp!.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: mx, y: my, button: 'left', clickCount: 1 })
              await cdp!.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mx, y: my, button: 'left', clickCount: 1 })
              mediaDiag = `clicked(${confirmPt.text})`
              await sleep(400)
              const stillOpen = await cdp!.evalJson<boolean>(`Boolean(document.querySelector('.MsgInputSendFileModalbox'))`).catch(() => false)
              if (!stillOpen) {
                mediaDiag = `submitted(${confirmPt.text})`
                break
              }
            }
          }
        }, isVideo ? 45_000 : Math.min(timeoutMs, 18_000))
        if (mediaWait.verdict?.ok) {
          lastMessageId = mediaWait.verdict.serverMessageId || `cdp-media-${now()}`
          log(`[cdp-im-fallback] media confirmed conv=${targetConvId} msgId=${lastMessageId} diag=${mediaDiag}`)
        } else {
          log(`[cdp-im-fallback] media failed conv=${targetConvId} diag=${mediaDiag} verdict=${mediaWait.verdict ? `${mediaWait.verdict.sendStatus}/${mediaWait.verdict.checkCode}` : 'timeout'}`)
          await dismissStaleModal()
          if (!out.content?.trim()) {
            if (mediaWait.verdict) {
              const code =
                mediaWait.verdict.sendStatus === 3 && (mediaWait.verdict.checkCode === 2 || mediaWait.verdict.checkMessage.includes('8610'))
                  ? 'E_IM_RISK_8610'
                  : 'E_BROWSER_MEDIA_SEND_FAILED'
              return { status: 'failed', code, at: now() }
            }
            return { status: 'failed', code: 'E_BROWSER_MEDIA_SEND_FAILED', at: now() }
          }
        }
      }

      // 4. 发送文本内容：拟人鼠标移动+微偏移点击聚焦 + 随机停顿 + CDP Input.insertText + 真实 Enter 键
      const text = (out.content || '').trim()
      if (text) {
        const pt = state.inputRect
        const textWait = await waitForSendVerdict(async () => {
          const jx = pt.x + (Math.random() - 0.5) * 14
          const jy = pt.y + (Math.random() - 0.5) * 8
          await cdp!.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: jx - 18, y: jy - 6 })
          await sleep(40 + Math.floor(Math.random() * 60))
          await cdp!.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: jx, y: jy })
          await sleep(40 + Math.floor(Math.random() * 60))
          await cdp!.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: jx, y: jy, button: 'left', clickCount: 1 })
          await cdp!.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: jx, y: jy, button: 'left', clickCount: 1 })
          await sleep(140 + Math.floor(Math.random() * 180))
          await cdp!.call('Input.insertText', { text })
          await sleep(220 + Math.floor(Math.random() * 260))
          await cdp!.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
          await sleep(30 + Math.floor(Math.random() * 50))
          await cdp!.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
        })
        if (textWait.verdict?.ok) {
          lastMessageId = textWait.verdict.serverMessageId || `cdp-im-${now()}`
          log(`[cdp-im-fallback] text confirmed conv=${targetConvId} msgId=${lastMessageId}`)
          return { status: 'confirmed', messageId: lastMessageId, at: now() }
        }
        if (textWait.verdict) {
          const code =
            textWait.verdict.sendStatus === 3 && (textWait.verdict.checkCode === 2 || textWait.verdict.checkMessage.includes('8610'))
              ? 'E_IM_RISK_8610'
              : 'E_BROWSER_SEND_FAILED'
          log(`[cdp-im-fallback] rejected conv=${targetConvId} status=${textWait.verdict.sendStatus}(${textWait.verdict.sendStatusName}) check=${textWait.verdict.checkCode} msg=${textWait.verdict.checkMessage.slice(0, 200)}`)
          return { status: 'failed', code, at: now() }
        }
        // Enter 已按下但未收到网络回包 → uncertain 严禁重发
        return { status: 'uncertain', code: 'E_SEND_TIMEOUT', at: now() }
      }

      if (lastMessageId) {
        return { status: 'confirmed', messageId: lastMessageId, at: now() }
      }
      return { status: 'failed', code: 'E_EMPTY_CONTENT', at: now() }
    } catch (e) {
      log(`[cdp-im-fallback] error conv=${targetConvId}: ${(e as Error).message}`)
      return { status: 'failed', code: 'E_BROWSER_UNREACHABLE', at: now() }
    } finally {
      cdp?.close()
    }
  }

  return {
    send(out: Outbound): Promise<SendReceipt> {
      return runSerialized(() => sendOnce(out))
    },
  }
}
