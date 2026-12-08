import { selectorFor } from './selectors.ts'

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

export const SCRIPTS = {
  readLoginStateScript,
  readCommentsScript,
  readThreadScript,
  readWorkMetaScript,
  readVideoSrcScript,
  readChatRowsScript,
  focusInputScript,
  submitAndVerifyScript,
}
