import { selectorFor, TEXT_MATCH } from './selectors.ts'

/**
 * 在页面里执行的脚本（字符串）。
 * 统一约定：**永远返回可 JSON 化的对象**，解析失败也要返回 `{ok:false, reason}`，
 * 绝不抛异常给 CDP 层——否则上层只能拿到一句 "evaluate failed"。
 */
const guard = (body: string) => `(() => { try { ${body} } catch (e) { return JSON.stringify({ ok: false, reason: String(e && e.message || e) }) } })()`

export function readLoginStateScript(): string {
  return guard(`
    const txt = (document.body && document.body.innerText || '').slice(0, 400);
    const captcha = Boolean(document.querySelector('${selectorFor('captcha').replace(/'/g, "\\'")}'));
    return JSON.stringify({
      ok: true,
      url: location.href,
      title: document.title,
      captcha,
      hasLoginButton: Boolean(document.querySelector('${selectorFor('loginMarkers').replace(/'/g, "\\'")}')),
      textSample: txt.slice(0, 120)
    });
  `)
}

export function readCommentsScript(limit = 20): string {
  return guard(`
    const nodes = [...document.querySelectorAll('${selectorFor('commentItem').replace(/'/g, "\\'")}')].slice(0, ${limit});
    const items = nodes.map((n) => {
      const textNode = n.querySelector('${selectorFor('commentText').replace(/'/g, "\\'")}');
      const attrs = {};
      for (const a of n.attributes) attrs[a.name] = String(a.value).slice(0, 80);
      const raw = n.innerHTML || '';
      return {
        commentId: n.getAttribute('data-comment-id') || n.getAttribute('data-id') || attrs['data-e2e-id'] || '',
        authorId: n.getAttribute('data-user-id') || '',
        authorName: n.getAttribute('data-nickname') || '',
        text: ((textNode ? textNode.innerText : n.innerText) || '').replace(/\\s+/g, ' ').slice(0, 300),
        hasTextExtra: /text_extra|mentioned|data-user-id/i.test(raw),
        replyCountText: ((n.innerText || '').match(/(\\d+)\\s*条回复/) || [])[1] || null,
        hasReply: Boolean(n.querySelector('${selectorFor('commentReplyBtn').replace(/'/g, "\\'")}'))
      };
    });
    return JSON.stringify({ ok: true, count: items.length, items });
  `)
}

export function readThreadScript(commentId: string): string {
  return guard(`
    const id = ${JSON.stringify(commentId)};
    const root = document.querySelector('[data-comment-id="' + id + '"]') || document.querySelector('[data-e2e="comment-item"]');
    if (!root) return JSON.stringify({ ok: false, reason: 'root_not_found' });
    const replies = [...root.querySelectorAll('[data-e2e="comment-item"] [class*="reply"], [class*="reply-item"]')].slice(0, 50);
    return JSON.stringify({
      ok: true,
      items: replies.map((n) => ({
        commentId: n.getAttribute('data-comment-id') || '',
        authorId: n.getAttribute('data-user-id') || '',
        text: ((n.innerText || '') || '').replace(/\\s+/g, ' ').slice(0, 300)
      }))
    });
  `)
}

export function readWorkMetaScript(): string {
  return guard(`
    const pick = (sels) => { for (const s of sels) { const n = document.querySelector(s); if (n) return (n.innerText || '').trim().slice(0, 200) } return '' };
    const v = document.querySelector('video');
    return JSON.stringify({
      ok: true,
      url: location.href,
      workId: (location.pathname.match(/(?:video|note)\\/(\\d+)/) || [])[1] || '',
      title: pick(${JSON.stringify([...(['[data-e2e="video-desc"]', '[class*="video-info-detail"] h1'] as string[])])}),
      author: pick(${JSON.stringify(['[data-e2e="video-author"]', '[class*="author-name"]'])}),
      durationSeconds: v && Number.isFinite(v.duration) ? v.duration : null,
      isImages: !v && Boolean(document.querySelector('img[class*="swiper"]'))
    });
  `)
}

export function readVideoSrcScript(): string {
  return guard(`
    const v = document.querySelector('video');
    if (!v) return JSON.stringify({ ok: false, reason: 'no_video' });
    const src = v.currentSrc || v.src || (v.querySelector('source') && v.querySelector('source').src) || '';
    return JSON.stringify({ ok: true, src, durationSeconds: Number.isFinite(v.duration) ? v.duration : null });
  `)
}

export function readChatRowsScript(limit = 20): string {
  return guard(`
    const rows = [...document.querySelectorAll('${selectorFor('chatListRow').replace(/'/g, "\\'")}')].slice(0, ${limit});
    return JSON.stringify({
      ok: true,
      items: rows.map((n) => ({
        conversationId: n.getAttribute('data-conversation-id') || n.getAttribute('data-id') || '',
        name: (n.innerText || '').replace(/\\s+/g, ' ').slice(0, 60),
        isGroup: /群/.test(n.innerText || '') || Boolean(n.querySelector('[class*="group"]'))
      }))
    });
  `)
}

/** 聚焦输入框（后续用 CDP Input.insertText 填内容，避免 dispatchEvent 造假的 input 事件） */
export function focusInputScript(kind: 'comment' | 'chat'): string {
  const sel = kind === 'comment' ? selectorFor('commentInput') : selectorFor('chatInput')
  return guard(`
    const box = document.querySelector('${sel.replace(/'/g, "\\'")}');
    if (!box) return JSON.stringify({ ok: false, reason: 'input_not_found' });
    box.focus();
    if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') box.value = '';
    return JSON.stringify({ ok: true, tag: box.tagName });
  `)
}

/** 点击发送并回读校验：找不到自己的文本就算未确认 */
export function submitAndVerifyScript(kind: 'comment' | 'chat', text: string): string {
  const btn = kind === 'comment' ? selectorFor('commentSubmit') : selectorFor('chatSend')
  return guard(`
    const btn = document.querySelector('${btn.replace(/'/g, "\\'")}');
    if (!btn) return JSON.stringify({ ok: false, reason: 'submit_not_found' });
    btn.click();
    const want = ${JSON.stringify(text.slice(0, 40))};
    const found = (document.body.innerText || '').includes(want);
    return JSON.stringify({ ok: true, verified: found });
  `)
}

/** 按文本兜底点按钮（CSS 命中不了时才用，不算"已确认"） */
function clickByTextScript(kind: 'comment' | 'chat'): string {
  const words = TEXT_MATCH[kind === 'comment' ? 'commentSubmit' : 'chatSend'] ?? ['发送']
  return guard(`
    const words = ${JSON.stringify(words)};
    const btns = [...document.querySelectorAll('button, [role="button"], [class*="send"]')];
    const hit = btns.find((b) => words.some((w) => (b.innerText || '').includes(w)));
    if (!hit) return JSON.stringify({ ok: false, reason: 'submit_not_found' });
    hit.click();
    return JSON.stringify({ ok: true, verified: false, via: 'text-match' });
  `)
}

/** 当前打开的会话标题与 ID：发消息前用它二次确认"我到底在跟谁说话" */
export function readCurrentChatScript(): string {
  return guard(`
    const title = document.querySelector('${selectorFor('chatTitle').replace(/'/g, "\'")}');
    const idNode = document.querySelector('[data-conversation-id]') || document.querySelector('[data-e2e="chat-header"]');
    return JSON.stringify({
      ok: true,
      conversationId: (idNode && (idNode.getAttribute('data-conversation-id') || idNode.getAttribute('data-id'))) || '',
      title: (title ? title.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 60)
    });
  `)
}

/** 点开指定会话（不发消息，只切窗口） */
export function openConversationScript(conversationId: string): string {
  return guard(`
    const want = ${JSON.stringify(conversationId)};
    const rows = [...document.querySelectorAll('${selectorFor('chatListRow').replace(/'/g, "\'")}')];
    const hit = rows.find((n) => (n.getAttribute('data-conversation-id') || n.getAttribute('data-id')) === want);
    if (!hit) return JSON.stringify({ ok: false, reason: 'conversation_not_found', rows: rows.length });
    hit.click();
    return JSON.stringify({ ok: true });
  `)
}

/** 读会话内消息（含发送者、时间、@ 列表、引用） */
export function readMessagesScript(limit = 30): string {
  return guard(`
    const nodes = [...document.querySelectorAll('${selectorFor('chatMessage').replace(/'/g, "\'")}')].slice(-${limit});
    const items = nodes.map((n) => {
      const attrs = {};
      for (const a of n.attributes) attrs[a.name] = String(a.value).slice(0, 80);
      const t = n.querySelector('time, [datetime]');
      const raw = n.innerHTML || '';
      return {
        seq: n.getAttribute('data-seq') || n.getAttribute('data-message-id') || attrs['data-id'] || '',
        at: (t && (t.getAttribute('datetime') || t.innerText)) || n.getAttribute('data-time') || null,
        senderId: n.getAttribute('data-user-id') || n.getAttribute('data-uid') || '',
        senderName: n.getAttribute('data-nickname') || '',
        text: ((n.innerText || '')).replace(/\\s+/g, ' ').trim().slice(0, 500),
        mentionedUserIds: [...n.querySelectorAll('[data-mention-uid]')].map((m) => m.getAttribute('data-mention-uid')),
        quoteSeq: (n.querySelector('[data-quote-seq]') || {}).getAttribute
          ? n.querySelector('[data-quote-seq]').getAttribute('data-quote-seq') : '',
        mediaKind: /video|视频/.test(raw) ? 'video-card' : /<img/i.test(raw) ? 'image' : ''
      };
    });
    return JSON.stringify({ ok: true, count: items.length, items });
  `)
}

/** 读互动通知（只有本账号视角能看到：被 @、评论被回复、点赞、关注） */
export function readNotificationsScript(limit = 20): string {
  return guard(`
    const rows = [...document.querySelectorAll('${selectorFor('notifyRow').replace(/'/g, "\'")}')].slice(0, ${limit});
    const items = rows.map((n) => {
      const txt = (n.innerText || '').replace(/\\s+/g, ' ');
      const links = [...n.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') || '');
      const join = links.join(' ');
      const workId = (join.match(/(?:video|note)\/(\d+)/) || [])[1] || '';
      const commentId = n.getAttribute('data-comment-id') || (join.match(/comment[_-]?id=(\d+)/) || [])[1] || '';
      const kind = /回复/.test(txt) ? 'comment_reply'
        : /@|提到/.test(txt) ? 'mention'
        : /赞/.test(txt) ? 'like'
        : /关注/.test(txt) ? 'follow' : 'mention';
      return {
        kind,
        workId,
        commentId,
        text: txt.slice(0, 200),
        actorId: n.getAttribute('data-user-id') || '',
        actorName: n.getAttribute('data-nickname') || '',
        hasLocator: Boolean(workId && commentId)
      };
    });
    return JSON.stringify({ ok: true, count: items.length, items });
  `)
}

export const SCRIPTS = {
  readLoginStateScript,
  readCommentsScript,
  readThreadScript,
  readWorkMetaScript,
  readVideoSrcScript,
  readChatRowsScript,
  focusInputScript,
  submitAndVerifyScript,
  clickByTextScript,
  readCurrentChatScript,
  openConversationScript,
  readMessagesScript,
  readNotificationsScript,
}
