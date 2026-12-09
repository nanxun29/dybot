import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore, memoryLevelFields, shouldForget } from '../src/features/memory.js'

test('memory level judgement, legacy projection, persistence and taboo protection', () => {
  assert.deepEqual(memoryLevelFields({ text: '别碰这个底线', importance: 0.5 }), {
    level: 0, levelTags: ['taboo'], levelReason: '禁区底线直接定档 0 级', protected: true,
  })
  assert.equal(memoryLevelFields({ text: '晚安', importance: 0.9, levelTags: ['routine'] }).level, 2)
  assert.equal(memoryLevelFields({ text: '刚才在路上', importance: 0.9, levelTags: ['transient'] }).level, 1)
  assert.equal(memoryLevelFields({ text: '我是做设计的', importance: 0.1, levelTags: ['identity'] }).level, 4)
  assert.equal(memoryLevelFields({ text: '我最喜欢海边', importance: 0.1, levelTags: ['preference'] }).level, 4)
  assert.equal(memoryLevelFields({ text: '我们约好下次一起去', importance: 0.3, levelTags: ['promise'] }).level, 3)
  assert.equal(memoryLevelFields({ text: '记住这件事', importance: 0.3, levelTags: ['user_stress'] }).level, 3)
  assert.equal(memoryLevelFields({ text: '我难受死了', importance: 0.3, levelTags: ['emotion_high'] }).level, 3)
  assert.deepEqual([0.1, 0.35, 0.5, 0.7, 0.9].map(importance => memoryLevelFields({ importance }).level), [1, 2, 3, 4, 5])

  const old = { source: 'auto', importance: 0.4, at: 1 }
  assert.equal(memoryLevelFields(old).level, 2)
  assert.equal(shouldForget({ ...old, levelTags: ['taboo'] }, Date.now()), false)

  const dir = mkdtempSync(join(tmpdir(), 'aurabot-memory-level-'))
  const previous = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  try {
    const memory = createMemoryStore({ dsh: {}, getConfig: () => ({ memory: {} }), hub: {}, log: { info() {}, warn() {} } })
    const added = memory.add({ text: '别提我的底线', importance: 0.5, source: 'auto' })
    const saved = JSON.parse(readFileSync(join(dir, 'memories.json'), 'utf8'))
    const stored = saved.items.find(item => item.id === added.id)
    assert.equal(stored.level, 0)
    assert.deepEqual(stored.levelTags, ['taboo'])
    assert.equal(stored.protected, true)
    assert.equal(shouldForget({ ...stored, at: 1 }, Date.now()), false)

    saved.items.push({ id: 'legacy', text: '普通事实', importance: 0.7, source: 'auto', at: 1 })
    writeFileSync(join(dir, 'memories.json'), JSON.stringify(saved))
    const listed = memory.list('', { allScopes: true }).find(item => item.id === 'legacy')
    assert.equal(listed.level, 4)
    assert.equal(listed.levelReason, '按重要度判定 4 级')
    const diskLegacy = JSON.parse(readFileSync(join(dir, 'memories.json'), 'utf8')).items.find(item => item.id === 'legacy')
    assert.equal(diskLegacy.level, undefined, 'legacy projection does not rewrite the stored record')
  } finally {
    if (previous === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
