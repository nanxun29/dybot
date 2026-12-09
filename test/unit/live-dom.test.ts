import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext, Script } from 'node:vm'
import { readChatRowsScript, readCommentsScript, openConversationScript, findConversationScript, readCurrentChatScript, readMessagesScript, readNotificationsScript, verifyChatSendScript, focusInputScript, prepareChatSendScript, submitChatScript, findCommentByIdScript, prepareCommentReplyScript, verifyCommentSentScript, detectChallengeScript, submitCommentReplyScript } from '../../src/channel/dom/scripts.ts'
import { createBrowserChannel } from '../../src/channel/browser-adapter.ts'

function fixture() {
  let clicked = false
  const row = {
    innerText: '某群友的私信',
    getAttribute: () => null,
    querySelector: () => null,
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 40 }),
    __reactFiber$fixture: {
      memoizedProps: {},
      return: { memoizedProps: { conversation: { id: 'stable-dm', type: 1 } }, return: null },
    },
  }
  const context = { document: { querySelectorAll: () => [row], querySelector: () => null }, window: { conversationStore: { curConversationId: 'stable-dm' } } }
  const evaluate = (script: string) => JSON.parse(runInNewContext(script, context))
  return { row, evaluate, clicked: () => clicked }
}

test('真实页面回归：无 data-id 的 React 会话仍有稳定 ID，昵称含群不误判群聊', () => {
  const f = fixture()
  const result = f.evaluate(readChatRowsScript())
  assert.equal(result.items[0].conversationId, 'stable-dm')
  assert.equal(result.items[0].isGroup, false)
  assert.equal(f.evaluate(findConversationScript('stable-dm')).hit, true)
  assert.equal(f.evaluate(findConversationScript('wrong-id')).hit, false)
  assert.equal(f.evaluate(openConversationScript('wrong-id')).ok, false)
  assert.equal(f.clicked(), false)
  assert.equal(f.evaluate(openConversationScript('stable-dm')).ok, true)
  assert.deepEqual(f.evaluate(openConversationScript('stable-dm')).clickPoint, { x: 60, y: 40 })
  assert.equal(f.clicked(), false)
  assert.equal(f.evaluate(readCurrentChatScript()).conversationId, 'stable-dm')
})

test('没有稳定 ID 的行继续留空，不把昵称当作目标', () => {
  const f = fixture()
  f.row.__reactFiber$fixture.return.memoizedProps.conversation.id = ''
  assert.equal(f.evaluate(readChatRowsScript()).items[0].conversationId, '')
})


test('新版消息气泡读取 server ID、发送者和时间，供去重和排除自身消息使用', () => {
  const date = new Date('2026-12-08T10:00:00Z')
  const node = {
    innerText: '联调消息', innerHTML: '', attributes: [],
    getAttribute: (key: string) => key === 'data-message-server-id' ? '90001' : null,
    querySelector: () => null, querySelectorAll: () => [],
    __reactFiber$fixture: { memoizedProps: {}, return: { memoizedProps: { message: { serverId: '90001', sender: '1001', createdAt: date } }, return: null } },
  }
  const result = JSON.parse(runInNewContext(readMessagesScript(), { Date, window: {}, document: { querySelectorAll: () => [node] } }))
  assert.equal(result.items[0].seq, '90001')
  assert.equal(result.items[0].senderId, '1001')
  assert.equal(result.items[0].at, date.toISOString())
})


test('虚拟消息列表顺序反转时仍读取最新消息，并排除上一会话残留气泡', () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    innerText: `msg-${25-i}`, innerHTML: '', attributes: [],
    getAttribute: (key: string) => key === 'data-message-server-id' ? String(25-i) : null,
    querySelector: () => null, querySelectorAll: () => [],
    __reactFiber$fixture: { memoizedProps: { message: { serverId: String(25-i), conversationId: i === 0 ? 'previous' : 'current', sender: '1001', createdAt: new Date(1000*(25-i)) } }, return: null },
  }))
  const result = JSON.parse(runInNewContext(readMessagesScript(3), { Date, window: { conversationStore: { curConversationId: 'current' } }, document: { querySelectorAll: () => rows } }))
  assert.deepEqual(result.items.map((x: {seq: string}) => x.seq), ['22', '23', '24'])
})


test('通知脚本在浏览器中可以编译执行，链接中的视频和评论 ID 不丢失', () => {
  const script = readNotificationsScript()
  assert.doesNotThrow(() => new Script(script))
  const row = { innerText: '回复', getAttribute: () => '', querySelectorAll: () => [{ getAttribute: () => '/video/123456?comment_id=98765' }] }
  const result = JSON.parse(runInNewContext(script, { document: { querySelectorAll: () => [row] } }))
  assert.equal(result.items[0].workId, '123456')
  assert.equal(result.items[0].commentId, '98765')
})


test('发送回执排除输入框、旧消息及其它发送者，只接受目标会话内本账号的新服务端消息', () => {
  const message = { serverId: 'new-id', sender: 'avatar', conversationId: 'pair' }
  const node = { innerText: '收到联调测试002', getAttribute: () => 'new-id', __reactFiber$fixture: { memoizedProps: { message }, return: null } }
  const ctx = { window: { conversationStore: { curConversationId: 'pair' } }, document: { body: { innerText: '收到联调测试002' }, querySelectorAll: () => [node] } }
  const check = (ids: string[] = []) => JSON.parse(runInNewContext(verifyChatSendScript('收到联调测试002', ids, 'avatar', 'pair'), ctx))
  assert.equal(check(['new-id']).verified, false)
  message.sender = 'owner'
  assert.equal(check().verified, false)
  message.sender = 'avatar'; message.conversationId = 'other'
  assert.equal(check().verified, false)
  message.conversationId = 'pair'
  assert.equal(check().messageId, 'new-id')
  ctx.document.querySelectorAll = () => []
  assert.equal(check().verified, false)
})


test('编辑器的零宽占位符不是已有草稿，真实文字仍拒绝覆盖', () => {
  const box = { innerText:'\u200b',tagName:'DIV',focus:()=>{} }
  const ctx = {document:{querySelector:()=>box}}
  assert.equal(JSON.parse(runInNewContext(focusInputScript('chat'),ctx)).ok,true)
  box.innerText='用户未发送草稿'
  assert.equal(JSON.parse(runInNewContext(focusInputScript('chat'),ctx)).reason,'input_not_empty')
})


test('发送预检必须同时匹配全局会话与已渲染编辑器的 curConversation', () => {
  const conversation={id:'old'}
  const editor={__reactFiber$fixture:{memoizedProps:{curConversation:conversation},return:null}}
  const context={window:{userInfoStore:{curLoginUserInfo:{uid:'avatar'}},conversationStore:{curConversationId:'pair'}},document:{querySelector:()=>editor,querySelectorAll:()=>[]}}
  assert.equal(JSON.parse(runInNewContext(prepareChatSendScript(),context)).ok,false)
  conversation.id='pair'
  assert.equal(JSON.parse(runInNewContext(prepareChatSendScript(),context)).ok,true)
})

test('SVG 发送箭头没有 click 方法时只派发一次 click 事件', () => {
  let clicks=0
  const button={dispatchEvent:()=>{clicks++}}
  class MouseEvent {type:string;options:unknown;constructor(type:string,options:unknown){this.type=type;this.options=options}}
  const result=JSON.parse(runInNewContext(submitChatScript(),{MouseEvent,document:{querySelector:()=>button}}))
  assert.equal(result.ok,true)
  assert.equal(clicks,1)
})

test('群聊消息从 React Fiber 提取 mentionedUsers / s:mentioned_users / richTextInfos 与干净正文', () => {
  const node = {
    innerText: '南浔 @西街长安',
    innerHTML: '',
    attributes: [],
    getAttribute: (k: string) => (k === 'data-message-server-id' ? '7717004781557990961' : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    __reactFiber$g: {
      memoizedProps: {
        message: {
          serverId: '7717004781557990961',
          conversationId: '7717004447167070757',
          sender: '82166024912',
          createdAt: new Date('2026-12-09T02:40:00.000Z'),
          mentionedUsers: ['7497125513350530106'],
          ext: { 's:mentioned_users': '7497125513350530106,82166024912', 's:referenced_message_id': '77170001' },
          parsedContent: {
            text: '@西街长安 你好',
            richTextInfos: [{ infoType: 1, info: { uid: '7497125513350530106' } }],
          },
        },
      },
      return: null,
    },
  }
  const out = JSON.parse(
    runInNewContext(readMessagesScript(10), {
      window: { conversationStore: { curConversationId: '7717004447167070757' } },
      document: { querySelectorAll: () => [node] },
    }),
  )
  assert.equal(out.ok, true)
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].text, '@西街长安 你好')
  assert.equal(out.items[0].quoteSeq, '77170001')
  assert.deepEqual(out.items[0].mentionedUserIds.sort(), ['7497125513350530106', '82166024912'])
})

test('评论 React Fiber cid 精准查找、仅点击本楼回复按钮、新 cid 回读确认', () => {
  let clickedOwn = 0
  let clickedNested = 0
  const nestedNode = { tagName: 'DIV' }
  const ownReplyBtn = {
    children: [],
    innerText: '回复',
    closest: () => targetNode,
    scrollIntoView: () => {},
    click: () => { clickedOwn += 1 },
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 30, height: 14 }),
  }
  const nestedReplyBtn = {
    children: [],
    innerText: '回复',
    closest: () => nestedNode,
    click: () => { clickedNested += 1 },
  }
  const targetNode = {
    innerText: '1111 回复',
    getAttribute: () => null,
    querySelectorAll: () => [nestedReplyBtn, ownReplyBtn],
    __reactFiber$c: {
      memoizedProps: { commentInfo: { cid: '7717004960487473977', user: { uid: '7497125513350530106' }, text: '1111' } },
      return: null,
    },
  }
  const newReplyNode = {
    innerText: '@南浔 收到测试回复',
    getAttribute: () => null,
    __reactFiber$c: {
      memoizedProps: {
        commentInfo: { cid: '7717999999999', replyId: '7717004960487473977', user: { uid: '7497125513350530106' }, text: '@南浔 收到测试回复' },
      },
      return: null,
    },
  }
  const ctx = {
    window: { userInfoStore: { curLoginUserInfo: { uid: '7497125513350530106' } } },
    document: { querySelector: () => null, querySelectorAll: (): unknown[] => [targetNode] },
  }
  const found = JSON.parse(runInNewContext(findCommentByIdScript('7717004960487473977'), ctx))
  assert.equal(found.visible, true)
  assert.equal(found.authorId, '7497125513350530106')

  const prep = JSON.parse(runInNewContext(prepareCommentReplyScript('7717004960487473977'), ctx))
  assert.equal(prep.ok, true)
  assert.equal(clickedOwn, 1)
  assert.equal(clickedNested, 0)

  const beforeVerify = JSON.parse(runInNewContext(verifyCommentSentScript('@南浔 收到测试回复', prep.previousCids, prep.uid), ctx))
  assert.equal(beforeVerify.verified, false)

  ctx.document.querySelectorAll = () => [targetNode, newReplyNode]
  const afterVerify = JSON.parse(runInNewContext(verifyCommentSentScript('@南浔 收到测试回复', prep.previousCids, prep.uid), ctx))
  assert.equal(afterVerify.verified, true)
  assert.equal(afterVerify.commentId, '7717999999999')
})

test('detectChallengeScript 忽略后台常驻 rmc-nocaptcha，准确拦截可见身份验证弹窗', () => {
  const safeIframe = {
    src: 'https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-nocaptcha/1.0.0.54/index.html',
    id: 'nocaptcha-container',
    className: '',
    getBoundingClientRect: () => ({ width: 100, height: 100 }),
  }
  const verifyDialog = {
    src: '',
    id: '',
    className: 'second_verification_modal',
    innerText: '身份验证 为保障账号安全，请先完成身份验证，以确保为本人操作',
    getBoundingClientRect: () => ({ width: 320, height: 240 }),
  }
  const safeRes = JSON.parse(
    runInNewContext(detectChallengeScript(), {
      document: { querySelectorAll: () => [safeIframe] },
    }),
  )
  assert.equal(safeRes.ok, true)
  assert.equal(safeRes.blocked, false)

  const blockedRes = JSON.parse(
    runInNewContext(detectChallengeScript(), {
      document: { querySelectorAll: () => [safeIframe, verifyDialog] },
    }),
  )
  assert.equal(blockedRes.ok, true)
  assert.equal(blockedRes.blocked, true)
})

test('BrowserChannel.send(comment) 优先走真实 page.click，命中二级验证弹窗立即返回 E_CHALLENGE_REQUIRED', async () => {
  const clicks: Array<{ x: number; y: number }> = []
  let verifyAttempts = 0
  const channel = createBrowserChannel({
    role: 'avatar',
    page: {
      currentUrl: async () => 'https://www.douyin.com/note/7705836040930126457',
      navigate: async () => {},
      click: async (x, y) => { clicks.push({ x, y }) },
      type: async () => {},
      pressEnter: async () => {},
      eval: async (expr) => {
        if (expr.includes('hasReplyBtn')) return { ok: true, visible: true, authorId: '7497125513350530106' }
        if (expr.includes('alreadyOpen')) return { ok: true, alreadyOpen: true }
        if (expr.includes('previousCids') && expr.includes('reply_button_not_found')) {
          assert.equal(expr.includes('if (false)'), true, '有 page.click 时不应走 JS 合成 click')
          return { ok: true, uid: '7497125513350530106', previousCids: ['7717004960487473977'], clickPoint: { x: 1120, y: 310 } }
        }
        if (expr.includes('focusedReplyMode')) return { ok: true, clickPoint: { x: 1180, y: 780 } }
        if (expr.includes('submit_not_found')) {
          assert.equal(expr.includes('if (false)'), true, '提交按钮应返回坐标由 page.click 真实点击')
          return { ok: true, clickPoint: { x: 1350, y: 780 } }
        }
        if (expr.includes('verified: true')) {
          verifyAttempts += 1
          return { ok: true, verified: false }
        }
        if (expr.includes('challenge_dialog_text')) {
          return { ok: true, blocked: true, reason: 'challenge_dialog_text', sample: '身份验证' }
        }
        return { ok: true }
      },
    },
  })

  const receipt = await channel.send(
    { target: { kind: 'comment', workId: '7705836040930126457', commentId: '7717004960487473977' }, content: '哈哈收到啦' },
    'op-challenge-test',
  )
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.code, 'E_CHALLENGE_REQUIRED')
  assert.equal(verifyAttempts, 3)
  assert.deepEqual(clicks, [
    { x: 1120, y: 310 },
    { x: 1180, y: 780 },
    { x: 1350, y: 780 },
  ])
  // 确保 submitCommentReplyScript(false) 可正常编译
  assert.doesNotThrow(() => new Script(submitCommentReplyScript(false)))
})

test('readCommentsScript：先按 commentId 去重再截断 limit，嵌套重复节点与无 cid 碎片不挤占名额', () => {
  const makeNode = (cid: string | null, uid: string, text: string) => ({
    attributes: [],
    innerHTML: '',
    innerText: text,
    getAttribute: () => null,
    querySelector: () => null,
    ...(cid
      ? {
          __reactFiber$c: {
            memoizedProps: { commentInfo: { cid, text, user: { uid, nickname: `用户${uid}` }, textExtra: [{ uid: 'bot-1' }] } },
            return: null,
          },
        }
      : {}),
  })
  // 模拟每条老评论有 6 个嵌套 DOM 节点 + 碎片“作者”标签，最后第 3 条才是新 @ 评论
  const nodes = [
    ...Array.from({ length: 6 }, () => makeNode('c1', 'u1', '老评论1')),
    makeNode(null, '', '作者'),
    ...Array.from({ length: 6 }, () => makeNode('c2', 'u2', '老评论2')),
    makeNode('c3', 'owner-1', '@西街长安 新评论'),
  ]
  const res = JSON.parse(runInNewContext(readCommentsScript(3), { document: { querySelectorAll: () => nodes } }))
  assert.equal(res.ok, true)
  assert.deepEqual(res.items.map((x: { commentId: string }) => x.commentId), ['c1', 'c2', 'c3'])
  assert.deepEqual(res.items[2].mentionIds, ['bot-1'])
})
