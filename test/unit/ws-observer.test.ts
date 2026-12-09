import test from 'node:test'
import assert from 'node:assert/strict'
import { WsObserver, type CdpLike, type WsFrame, type WsObserverOptions } from '../../src/channel/cdp/ws-observer.ts'
import type { CdpEvent } from '../../src/channel/cdp/client.ts'
import { classifyWsUrl, isDouyinUrl } from '../../src/channel/cdp/ws-urls.ts'

function fakeCdp() {
  const listeners = new Set<(e: CdpEvent) => void>()
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = []
  const client: CdpLike = {
    async send(method, params) {
      sent.push({ method, params })
      return {}
    },
    on(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
  }
  return {
    client,
    sent,
    emit(method: string, params: Record<string, unknown>) {
      for (const l of [...listeners]) l({ method, params })
    },
  }
}

function setup(over: Partial<WsObserverOptions> = {}) {
  const cdp = fakeCdp()
  const frames: WsFrame[] = []
  const events: string[] = []
  let clock = 1000
  const obs = new WsObserver(cdp.client, {
    onFrame: (f) => frames.push(f),
    onEvent: (e) => events.push(e.kind + (e.reason ? `:${e.reason}` : '')),
    now: () => clock,
    ...over,
  })
  return { ...cdp, obs, frames, events, tick: (ms: number) => (clock += ms), setClock: (v: number) => (clock = v) }
}

test('只监听 douyin 主机，其它连接完全忽略', async () => {
  const { obs, emit, events } = setup()
  await obs.start()
  emit('Network.webSocketCreated', { requestId: 'r1', url: 'wss://api.example.com/im' })
  emit('Network.webSocketFrameReceived', {
    requestId: 'r1',
    response: { opcode: 1, payloadData: '{"a":1}' },
  })
  assert.deepEqual(events, [])
  assert.equal(obs.stats().frames, 0)
})

test('JSON 帧被解析，方向与字节数正确', async () => {
  const { obs, emit, frames } = setup()
  await obs.start()
  emit('Network.webSocketCreated', { requestId: 'r1', url: 'wss://im.douyin.com/ws/im/message' })
  emit('Network.webSocketFrameReceived', {
    requestId: 'r1',
    response: { opcode: 1, payloadData: '{"type":"msg","text":"在吗"}' },
  })
  emit('Network.webSocketFrameSent', {
    requestId: 'r1',
    response: { opcode: 1, payloadData: '{"type":"ack"}' },
  })

  assert.equal(frames.length, 2)
  assert.equal(frames[0]?.direction, 'received')
  assert.equal(frames[0]?.parsed, 'json')
  assert.equal(frames[0]?.channel, 'dm')
  assert.deepEqual(frames[0]?.json, { type: 'msg', text: '在吗' })
  assert.ok((frames[0]?.bytes ?? 0) > 0)
  assert.equal(frames[1]?.direction, 'sent')
  assert.equal(obs.stats().byChannel.dm, 2)
})

test('二进制帧标记为未解析，不冒充已理解', async () => {
  const { obs, emit, frames } = setup()
  await obs.start()
  emit('Network.webSocketCreated', { requestId: 'r2', url: 'wss://im.douyin.com/ws/im' })
  emit('Network.webSocketFrameReceived', {
    requestId: 'r2',
    response: { opcode: 2, payloadData: Buffer.from([1, 2, 3, 4]).toString('base64') },
  })
  assert.equal(frames[0]?.parsed, 'binary-unparsed')
  assert.equal(frames[0]?.json, undefined)
})

test('超大帧被丢弃并记录原因（防止内存被一条帧打爆）', async () => {
  const { obs, emit, frames, events } = setup({ maxPayloadBytes: 16 })
  await obs.start()
  emit('Network.webSocketCreated', { requestId: 'r3', url: 'wss://im.douyin.com/ws/im' })
  emit('Network.webSocketFrameReceived', {
    requestId: 'r3',
    response: { opcode: 1, payloadData: 'x'.repeat(100) },
  })
  assert.equal(frames.length, 0)
  assert.ok(events.some((e) => e.startsWith('dropped:payload_too_large')))
  assert.equal(obs.stats().dropped, 1)
})

test('限流：超过每秒上限后丢帧，不阻塞', async () => {
  const { obs, emit, frames, setClock } = setup({ maxFramesPerSecond: 2 })
  await obs.start()
  setClock(5000)
  emit('Network.webSocketCreated', { requestId: 'r4', url: 'wss://im.douyin.com/ws/im' })
  for (let i = 0; i < 5; i += 1) {
    emit('Network.webSocketFrameReceived', { requestId: 'r4', response: { opcode: 1, payloadData: `{"i":${i}}` } })
  }
  assert.equal(frames.length, 2)
  assert.equal(obs.stats().dropped, 3)
})

test('连接关闭后不再收帧；未登记 requestId 的帧被忽略', async () => {
  const { obs, emit, frames } = setup()
  await obs.start()
  emit('Network.webSocketCreated', { requestId: 'r5', url: 'wss://im.douyin.com/ws/im' })
  emit('Network.webSocketClosed', { requestId: 'r5' })
  emit('Network.webSocketFrameReceived', { requestId: 'r5', response: { opcode: 1, payloadData: '{"x":1}' } })
  emit('Network.webSocketFrameReceived', { requestId: 'nope', response: { opcode: 1, payloadData: '{"x":2}' } })
  assert.equal(frames.length, 0)
  assert.equal(obs.stats().connections, 0)
})

test('URL 分类是启发式，未知必须归 unknown 而不是猜', () => {
  assert.equal(classifyWsUrl('wss://im.douyin.com/ws/im/message').channel, 'dm')
  assert.equal(classifyWsUrl('wss://some.douyin.com/api/comment/list').channel, 'comment')
  assert.equal(classifyWsUrl('wss://x.douyin.com/mystery').channel, 'unknown')
  assert.equal(classifyWsUrl('wss://im.douyin.com/im').confidence, 'heuristic')

  assert.equal(isDouyinUrl('wss://www.douyin.com/x'), true)
  assert.equal(isDouyinUrl('wss://douyin.com.evil.com/x'), false)
})

test('start 会开 Network 域，stop 后不再收事件', async () => {
  const { obs, sent, emit, frames } = setup()
  await obs.start()
  assert.ok(sent.some((s) => s.method === 'Network.enable'))
  emit('Network.webSocketCreated', { requestId: 'r6', url: 'wss://im.douyin.com/ws/im' })
  obs.stop()
  emit('Network.webSocketFrameReceived', { requestId: 'r6', response: { opcode: 1, payloadData: '{}' } })
  assert.equal(frames.length, 0)
})
