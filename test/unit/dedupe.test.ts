import test from 'node:test'
import assert from 'node:assert/strict'
import { completeEvent, dedupeKeys } from '../../src/core/dedupe.ts'
import type { ChannelEvent } from '../../src/types.ts'

const ev = (over: Partial<ChannelEvent> = {}): ChannelEvent => ({
  id: 'x',
  type: 'comment.created',
  at: 1_700_000_000_000,
  receivedBy: 'owner',
  sendAs: 'avatar',
  source: 'notify',
  confidence: 'low',
  ...over,
})

test('有评论 ID 时精确去重，不依赖时间', () => {
  const a = ev({ commentId: 'c1', at: 1 })
  const b = ev({ commentId: 'c1', at: 999_999 })
  assert.ok(dedupeKeys(a).includes('comment:c1'))
  assert.deepEqual(dedupeKeys(a), dedupeKeys(b))
})

test('通知先到（无 ID）→ 页面补全（有 ID）能归一到同一事件', () => {
  const notify = ev({
    receivedBy: 'owner',
    source: 'notify',
    actorId: 'u9',
    workId: 'w1',
    text: '这个模型是什么？',
    confidence: 'low',
  })
  const page = ev({
    receivedBy: 'owner',
    source: 'dom',
    actorId: 'u9',
    workId: 'w1',
    threadId: 't1',
    commentId: 'c42',
    confidence: 'high',
    locator: 'page-query',
  })

  const shared = dedupeKeys(notify).filter((k) => dedupeKeys(page).includes(k))
  assert.ok(shared.length > 0, '两条来源必须有交集键，否则会重复入库')

  const { merged, filled } = completeEvent(notify, page)
  assert.equal(merged.commentId, 'c42')
  assert.equal(merged.threadId, 't1')
  assert.equal(merged.confidence, 'high')
  assert.deepEqual(filled.sort(), ['commentId', 'confidence', 'threadId'])
})

test('补全只填空，不覆盖已有非空值', () => {
  const existing = ev({ commentId: 'c1', text: '原始文本', confidence: 'high' })
  const incoming = ev({ commentId: 'c1', text: '另一份文本', confidence: 'low' })
  const { merged } = completeEvent(existing, incoming)
  assert.equal(merged.text, '原始文本')
  assert.equal(merged.confidence, 'high')
})

test('私信按 seq 去重，无 seq 时退文本指纹 + 时间桶', () => {
  const withSeq = ev({ type: 'dm.received', conversationId: 'conv1', seq: '100' })
  assert.ok(dedupeKeys(withSeq).includes('dm:conv1:seq:100'))

  const noSeq = ev({ type: 'dm.received', conversationId: 'conv1', text: '你好' })
  const same = ev({ type: 'dm.received', conversationId: 'conv1', text: '你好', at: 1_700_000_010_000 })
  assert.ok(dedupeKeys(noSeq).some((k) => dedupeKeys(same).includes(k)))
})
