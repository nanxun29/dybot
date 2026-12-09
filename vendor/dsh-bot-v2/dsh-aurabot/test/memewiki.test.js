// 梗百科：命中、候选提取、噪声过滤、尺度与词条格式。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { extractMemeQuery, findMeme, searchMeme, degreeHint, memeLine } from '../src/features/memewiki.js'

const memes = [
  { title: '去码头整点薯条', slug: 'matou', tags: '', aliases: 'zdjd', usage: '表示先干点正事，也用来摆烂', summary: '出自一段海边视频' },
  { title: '薯条', slug: '', tags: '', aliases: '', usage: '', summary: '一种食物' },
  { title: '抽象', slug: '', tags: '', aliases: '', usage: '形容离谱', summary: '形容事情离谱到好笑' },
  { title: '48上单', slug: '', tags: '', aliases: '', usage: '', summary: '' },
]

test('梗：问梗时最长词条优先，普通句子提到梗不触发', () => {
  assert.equal(findMeme('去码头整点薯条是什么梗', memes).title, '去码头整点薯条')
  assert.equal(findMeme('薯条', memes).title, '薯条')
  assert.equal(findMeme('我晚上准备去码头整点薯条吃一顿', memes), null)
  assert.equal(findMeme('今天天气不错', memes), null)
})

test('梗：识别问梗候选、唤醒词与停用闲聊', () => {
  assert.equal(extractMemeQuery('大肥鱼，去码头整点薯条是什么梗？'), '去码头整点薯条')
  assert.equal(extractMemeQuery('抽象怎么用'), '抽象')
  assert.equal(extractMemeQuery('在吗'), '')
  assert.equal(extractMemeQuery('你现在什么人格'), '')
  assert.equal(findMeme('码头整是什么梗', memes).title, '去码头整点薯条')
})

test('梗：精确别名与短数字前缀可查，避免短中文误匹配', () => {
  assert.equal(searchMeme('zdjd', memes).title, '去码头整点薯条')
  assert.equal(searchMeme('48', memes).title, '48上单')
  assert.equal(searchMeme('码头', memes), null)
})

test('梗：捆绑离线词库可读且含 6668 条数据', () => {
  const db = new DatabaseSync(fileURLToPath(new URL('../src/modules/memewiki/memes.db', import.meta.url)), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memes').get().n, 6668)
    assert.ok(db.prepare('SELECT title FROM memes WHERE title = ?').get('尼罗河二圣'))
  } finally { db.close() }
})

test('梗：尺度分档与注入长度上限', () => {
  assert.match(degreeHint(10), /黑称不接/)
  assert.match(degreeHint(40), /不损长相/)
  assert.match(degreeHint(60), /社区语境/)
  assert.match(degreeHint(90), /放开串/)
  const line = memeLine(memes[0], { degree: 55, maxChars: 300 })
  assert.ok(line.length <= 300)
  assert.match(line, /先自然接梗/)
  assert.match(line, /怎么用 \/ 怎么接/)
})
