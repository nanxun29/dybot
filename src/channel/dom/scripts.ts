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
    // 验证码检测需排除抖音登录后常驻的「安全存储/无感验证」iframe：
    //   - nocaptcha-container / rmc-nocaptcha：无感验证中心，语义上是「无需验证码」
    //   - x-storage-web / storage-bridge：安全存储桥
    // 这些组件 URL 含 verify/verifycenter，但**不是**需要人工处理的验证码弹窗。
    const captchaEls = [...document.querySelectorAll('${selectorFor('captcha').replace(/'/g, "\\'")}')];
    const isSafeStorage = (el) => {
      const src = (el.src || el.getAttribute && el.getAttribute('src') || '') + ' ' + (el.id || '') + ' ' + (el.className || '');
      return /nocaptcha|storage-bridge|x-storage|verifycenter|rmc-nocaptcha/i.test(src);
    };
    const captcha = captchaEls.some((el) => !isSafeStorage(el));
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

const commentFiberHelpers = `
  const readCommentFiber = (n) => {
    const fKey = Object.keys(n).find((k) => k.startsWith('__reactFiber$'));
    let fiber = fKey ? n[fKey] : null;
    for (let d = 0; fiber && d < 12; d++, fiber = fiber.return) {
      const p = fiber.memoizedProps;
      const info = p && (p.commentInfo || (p.comment && p.comment.cid ? p.comment : null));
      if (info && (info.cid || info.commentId)) return info;
    }
    return null;
  };
  const commentIdOf = (n, info) => String((info && (info.cid || info.commentId)) || n.getAttribute('data-comment-id') || n.getAttribute('data-id') || '');
`;

export function readCommentsScript(limit = 20): string {
  return guard(`
    ${commentFiberHelpers}
    const nodes = [...document.querySelectorAll('${selectorFor('commentItem').replace(/'/g, "\\'")}')];
    const seen = new Set();
    const items = [];
    for (const n of nodes) {
      if (items.length >= ${limit}) break;
      const textNode = n.querySelector('${selectorFor('commentText').replace(/'/g, "\\'")}');
      const attrs = {};
      for (const a of n.attributes) attrs[a.name] = String(a.value).slice(0, 80);
      const raw = n.innerHTML || '';
      const info = readCommentFiber(n);
      const cid = commentIdOf(n, info) || attrs['data-e2e-id'] || '';
      // 同条评论常有 6-8 层嵌套子节点命中选择器：必须先按 cid 去重再截断 limit，否则前几条老评论会挤占全部名额
      if (cid) {
        if (seen.has(cid)) continue;
        seen.add(cid);
      } else if (!info) {
        // 无 cid 且无 Fiber commentInfo 的碎片节点（如“作者”徽标）不入列表
        continue;
      }
      const textExtra =
        info && Array.isArray(info.textExtra)
          ? info.textExtra
          : info && Array.isArray(info.text_extra)
            ? info.text_extra
            : [];
      const mentionIds = textExtra.map((t) => String(t && (t.uid || t.user_id || t.userId) || '')).filter(Boolean);
      const inlineReplies =
        info && Array.isArray(info.replyComment)
          ? info.replyComment
          : info && Array.isArray(info.reply_comment)
            ? info.reply_comment
            : [];
      const repliedAuthorIds = [...new Set(inlineReplies.map((r) => String(r && r.user && r.user.uid || '')).filter(Boolean))];
      const domText = ((textNode ? textNode.innerText : n.innerText) || '').replace(/\\s+/g, ' ').slice(0, 300);
      items.push({
        commentId: cid,
        authorId: String((info && info.user && info.user.uid) || n.getAttribute('data-user-id') || ''),
        authorName: String((info && info.user && info.user.nickname) || n.getAttribute('data-nickname') || ''),
        text: String((info && info.text) || domText).replace(/\\s+/g, ' ').slice(0, 300),
        mentionIds,
        repliedAuthorIds,
        hasTextExtra: mentionIds.length > 0 || /text_extra|mentioned|data-user-id/i.test(raw),
        replyCountText: (info && typeof info.replyTotal === 'number') ? String(info.replyTotal) : (((n.innerText || '').match(/(\\d+)\\s*条回复/) || [])[1] || null),
        hasReply: Boolean(n.querySelector('${selectorFor('commentReplyBtn').replace(/'/g, "\\'")}'))
      });
    }
    return JSON.stringify({ ok: true, count: items.length, items });
  `)
}

export function findCommentByIdScript(commentId: string): string {
  return guard(`
    ${commentFiberHelpers}
    const want = ${JSON.stringify(commentId)};
    const nodes = [...document.querySelectorAll('${selectorFor('commentItem').replace(/'/g, "\\'")}')];
    let hit = null;
    let info = null;
    for (const n of nodes) {
      const f = readCommentFiber(n);
      if (commentIdOf(n, f) === want) { hit = n; info = f; break; }
    }
    if (!hit) {
      const legacy = document.querySelector('[data-comment-id="' + want + '"]');
      if (legacy) hit = legacy;
    }
    if (!hit) return JSON.stringify({ ok: true, visible: false });
    const replyEl = [...hit.querySelectorAll('span, button, div, p')].find(
      (el) => el.children.length === 0 && (el.innerText || '').trim() === '回复' && (el.closest('[data-e2e="comment-item"]') === hit || !el.closest('[data-e2e="comment-item"]'))
    );
    return JSON.stringify({
      ok: true,
      visible: true,
      authorId: String((info && info.user && info.user.uid) || hit.getAttribute('data-user-id') || ''),
      text: String((info && info.text) || (hit.innerText || '')).replace(/\\s+/g, ' ').trim().slice(0, 160),
      hasReplyBtn: Boolean(replyEl)
    });
  `)
}

export function detectChallengeScript(): string {
  return guard(`
    const isSafeBg = (el) => {
      const s = (el.src || (el.getAttribute && el.getAttribute('src')) || '') + ' ' + (el.id || '') + ' ' + (el.className || '');
      return /nocaptcha|storage-bridge|x-storage|verifycenter|rmc-nocaptcha/i.test(s);
    };
    const isVisible = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return true;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const hits = [...document.querySelectorAll('${selectorFor('captcha').replace(/'/g, "\\'")}')].filter(
      (el) => !isSafeBg(el) && isVisible(el)
    );
    if (hits.length) {
      return JSON.stringify({
        ok: true,
        blocked: true,
        reason: 'challenge_element',
        sample: String((hits[0].innerText || hits[0].id || hits[0].className || '')).replace(/\\s+/g, ' ').trim().slice(0, 120)
      });
    }
    const dialogs = [...document.querySelectorAll('[role="dialog"], [class*="modal"], [class*="verify"], [class*="Verify"], [class*="captcha"], [class*="Captcha"]')];
    const re = /为保障账号安全|请先完成身份验证|请完成安全验证|短信验证|滑块验证|身份验证/;
    for (const d of dialogs) {
      if (isSafeBg(d) || !isVisible(d)) continue;
      const t = String(d.innerText || '').replace(/\\s+/g, ' ').trim();
      if (t && t.length <= 600 && re.test(t)) {
        return JSON.stringify({ ok: true, blocked: true, reason: 'challenge_dialog_text', sample: t.slice(0, 120) });
      }
    }
    return JSON.stringify({ ok: true, blocked: false });
  `)
}

export function ensureCommentPanelOpenScript(autoClick = true): string {
  return guard(`
    const visible = [...document.querySelectorAll('${selectorFor('commentItem').replace(/'/g, "\\'")}')].some((n) => {
      const r = n.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (visible) return JSON.stringify({ ok: true, alreadyOpen: true });
    const icon = document.querySelector('[data-e2e="feed-comment-icon"]');
    if (!icon) return JSON.stringify({ ok: true, alreadyOpen: false, iconFound: false });
    if (${autoClick ? 'true' : 'false'}) {
      if (typeof icon.click === 'function') icon.click();
      else icon.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    const rect = icon.getBoundingClientRect();
    return JSON.stringify({ ok: true, alreadyOpen: false, iconFound: true, clickPoint: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } });
  `)
}

export function prepareCommentReplyScript(commentId: string, autoClick = true): string {
  return guard(`
    ${commentFiberHelpers}
    const want = ${JSON.stringify(commentId)};
    const nodes = [...document.querySelectorAll('${selectorFor('commentItem').replace(/'/g, "\\'")}')];
    const previousCids = [];
    let hit = null;
    let hitInfo = null;
    let hitVisible = false;
    for (const n of nodes) {
      const f = readCommentFiber(n);
      const cid = commentIdOf(n, f);
      if (cid) previousCids.push(cid);
      if (cid === want) {
        const r = typeof n.getBoundingClientRect === 'function' ? n.getBoundingClientRect() : null;
        const isVis = Boolean(r && r.width > 0 && r.height > 0);
        if (!hit || (!hitVisible && isVis)) {
          hit = n;
          hitInfo = f;
          hitVisible = isVis;
        }
      }
    }
    if (!hit) return JSON.stringify({ ok: false, reason: 'comment_not_found' });
    const replyEl = [...hit.querySelectorAll('span, button, div, p')].find(
      (el) => el.children.length === 0 && (el.innerText || '').trim() === '回复' && el.closest('[data-e2e="comment-item"]') === hit
    );
    if (!replyEl) return JSON.stringify({ ok: false, reason: 'reply_button_not_found' });
    replyEl.scrollIntoView && replyEl.scrollIntoView({ block: 'center' });
    if (${autoClick ? 'true' : 'false'}) {
      if (typeof replyEl.click === 'function') replyEl.click();
      else replyEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    const rect = replyEl.getBoundingClientRect();
    const uid = window.userInfoStore && window.userInfoStore.curLoginUserInfo && window.userInfoStore.curLoginUserInfo.uid ? String(window.userInfoStore.curLoginUserInfo.uid) : '';
    return JSON.stringify({
      ok: true,
      uid,
      targetAuthorId: String((hitInfo && hitInfo.user && hitInfo.user.uid) || ''),
      previousCids,
      clickPoint: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    });
  `)
}

export function focusCommentReplyInputScript(): string {
  return guard(`
    const candidates = [
      ...document.querySelectorAll('.comment-input-inner-container .public-DraftEditor-content[contenteditable="true"]'),
      ...document.querySelectorAll('.comment-input-inner-container [contenteditable="true"]'),
      ...document.querySelectorAll('.comment-input-container-focus [contenteditable="true"]'),
      ...document.querySelectorAll('#comment-input-container [contenteditable="true"]'),
      ...document.querySelectorAll('${selectorFor('commentInput').replace(/'/g, "\\'")}'),
    ];
    const box = candidates.find((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || candidates[0];
    if (!box) return JSON.stringify({ ok: false, reason: 'input_not_found' });
    const existing = (box.value || box.innerText || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim();
    if (existing) return JSON.stringify({ ok: false, reason: 'input_not_empty' });
    box.scrollIntoView && box.scrollIntoView({ block: 'center' });
    box.focus();
    const rect = box.getBoundingClientRect();
    return JSON.stringify({
      ok: true,
      tag: box.tagName,
      focusedReplyMode: Boolean(box.closest('.comment-input-inner-container, .comment-input-container-focus')),
      clickPoint: rect.width && rect.height ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null
    });
  `)
}

export function submitCommentReplyScript(autoClick = true): string {
  return guard(`
    const candidates = [
      ...document.querySelectorAll('.comment-input-inner-container .public-DraftEditor-content[contenteditable="true"]'),
      ...document.querySelectorAll('.comment-input-inner-container [contenteditable="true"]'),
      ...document.querySelectorAll('.comment-input-container-focus [contenteditable="true"]'),
    ];
    const box = candidates.find((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || candidates[0];
    const container = box && box.closest('.comment-input-inner-container, .comment-input-container-focus, #comment-input-container');
    const btn =
      (container && container.querySelector('.commentInput-right-ct span:last-child')) ||
      document.querySelector('.comment-input-container-focus .commentInput-right-ct span:last-child') ||
      document.querySelector('#comment-input-container .commentInput-right-ct span:last-child') ||
      document.querySelector('${selectorFor('commentSubmit').replace(/'/g, "\\'")}');
    if (!btn) return JSON.stringify({ ok: false, reason: 'submit_not_found' });
    const rect = typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
    if (${autoClick ? 'true' : 'false'}) {
      if (typeof btn.click === 'function') btn.click();
      else btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    return JSON.stringify({
      ok: true,
      clickPoint: rect && rect.width > 0 && rect.height > 0 ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null
    });
  `)
}

export function verifyCommentSentScript(text: string, previousCids: string[], uid: string): string {
  return guard(`
    ${commentFiberHelpers}
    const want = ${JSON.stringify(text)}.replace(/\\s+/g, '');
    const core = want.replace(/^@[^\\s]+/, '').slice(0, 24) || want.slice(0, 24);
    const previous = new Set(${JSON.stringify(previousCids)});
    const expectUid = ${JSON.stringify(uid)};
    const nodes = [...document.querySelectorAll('${selectorFor('commentItem').replace(/'/g, "\\'")}')];
    for (const n of nodes) {
      const info = readCommentFiber(n);
      const cid = commentIdOf(n, info);
      if (!cid || cid === '0' || cid.startsWith('-') || previous.has(cid)) continue;
      const authorUid = String((info && info.user && info.user.uid) || '');
      if (expectUid && authorUid && authorUid !== expectUid) continue;
      const actual = String((info && info.text) || (n.innerText || '')).replace(/\\s+/g, '');
      if (actual.includes(core) || (want && actual.includes(want.slice(0, 24)))) {
        return JSON.stringify({
          ok: true,
          verified: true,
          commentId: cid,
          replyId: String((info && info.replyId) || '')
        });
      }
    }
    return JSON.stringify({ ok: true, verified: false });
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

export function readUserWorksScript(limit = 20): string {
  return guard(`
    const listRoot = document.querySelector('[data-e2e="user-post-list"]');
    const links = listRoot
      ? [...listRoot.querySelectorAll('a[href*="/video/"], a[href*="/note/"]')]
      : [...document.querySelectorAll('a[href*="/video/"], a[href*="/note/"]')];
    if (!links.length) {
      return JSON.stringify({ ok: false, reason: 'works_loading', hasListRoot: Boolean(listRoot) });
    }
    const seen = new Set();
    const items = [];
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const m = href.match(/\\/(video|note)\\/(\\d+)/);
      if (!m || seen.has(m[2])) continue;
      seen.add(m[2]);
      items.push({
        workId: m[2],
        isImages: m[1] === 'note',
        title: (a.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 160)
      });
      if (items.length >= ${limit}) break;
    }
    return JSON.stringify({ ok: true, count: items.length, items });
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

// 2026-12 真机：conversation-item 不再带 data-id；稳定 ID 在对应 React 组件的 conversation 中。
// 只读取当前 DOM 行对应的组件，不按昵称匹配、不调用私有网络接口。
const conversationHelpers = `
  const conversationFor = (n) => {
    const key = Object.keys(n).find((k) => k.startsWith('__reactFiber$'));
    let fiber = key ? n[key] : null;
    for (let depth = 0; fiber && depth < 8; depth++, fiber = fiber.return) {
      const c = fiber.memoizedProps && fiber.memoizedProps.conversation;
      if (c && typeof c.id === 'string' && c.id) return c;
    }
    return null;
  };
  const conversationIdFor = (n) => n.getAttribute('data-conversation-id') || n.getAttribute('data-id') || (conversationFor(n) || {}).id || '';
`;

export function scrollChatListTopScript(): string {
  return guard(`
    const container =
      document.querySelector('.conversationConversationListwrapper') ||
      (() => {
        let el = document.querySelector('${selectorFor('chatListRow').replace(/'/g, "\\'")}');
        while (el && el !== document.body) {
          if (el.scrollHeight > el.clientHeight + 20) return el;
          el = el.parentElement;
        }
        return null;
      })();
    if (!container) return JSON.stringify({ ok: true, scrolled: false, prevScrollTop: 0 });
    const prevScrollTop = container.scrollTop || 0;
    if (prevScrollTop > 0) {
      container.scrollTop = 0;
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
    }
    return JSON.stringify({ ok: true, scrolled: prevScrollTop > 0, prevScrollTop });
  `)
}

export function readChatRowsScript(limit = 20): string {
  return guard(`
    ${conversationHelpers}
    const listWrap = document.querySelector('.conversationConversationListwrapper');
    if (listWrap && listWrap.scrollTop > 0) {
      listWrap.scrollTop = 0;
      listWrap.dispatchEvent(new Event('scroll', { bubbles: true }));
      return JSON.stringify({ ok: false, reason: 'conversations_loading' });
    }
    const rows = [...document.querySelectorAll('${selectorFor('chatListRow').replace(/'/g, "\\'")}')].slice(0, ${limit});
    const store = window.conversationStore;
    if (!store || store.isLoading || !rows.length) {
      return JSON.stringify({ ok: false, reason: 'conversations_loading' });
    }
    return JSON.stringify({
      ok: true,
      items: rows.map((n) => {
        const conv = conversationFor(n);
        return {
          conversationId: conversationIdFor(n),
          name: (n.innerText || '').replace(/\\s+/g, ' ').slice(0, 60),
          isGroup: conv ? conv.type === 2 : Boolean(n.querySelector('[class*="group"]')),
          lastMessageId: String((conv && conv.lastMessage && (conv.lastMessage.serverId || conv.lastMessage.id)) || ''),
          lastSenderId: String((conv && conv.lastMessage && conv.lastMessage.sender) || ''),
        };
      })
    });
  `)
}

/** 聚焦输入框（后续用 CDP Input.insertText 填内容，避免 dispatchEvent 造假的 input 事件） */
export function focusInputScript(kind: 'comment' | 'chat'): string {
  const sel = kind === 'comment' ? selectorFor('commentInput') : selectorFor('chatInput')
  return guard(`
    const box = document.querySelector('${sel.replace(/'/g, "\\'")}');
    if (!box) return JSON.stringify({ ok: false, reason: 'input_not_found' });
    if ((box.value || box.innerText || '').replace(/[\\u200B-\\u200D\\uFEFF]/g, '').trim()) return JSON.stringify({ ok: false, reason: 'input_not_empty' });
    box.focus();
    if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') box.value = '';
    return JSON.stringify({ ok: true, tag: box.tagName });
  `)
}

/** 回执只接受本账号在目标会话中新出现的服务端消息，不读取输入框作为证据。 */
const renderedChatHelper = `
  const editor = document.querySelector('[contenteditable="true"]');
  let fiber = editor && editor[Object.keys(editor).find(k => k.startsWith('__reactFiber$'))];
  let renderedConversationId = '';
  for (let depth = 0; fiber && depth < 24; depth++, fiber = fiber.return) {
    const c = fiber.memoizedProps && fiber.memoizedProps.curConversation;
    if (c && typeof c.id === 'string') { renderedConversationId = c.id; break; }
  }
`;

export function submitChatScript(): string {
  return guard(`
    const button = document.querySelector('${selectorFor('chatSend').replace(/'/g, "\\'")}');
    if (!button) return JSON.stringify({ ok: false, reason: 'submit_not_found' });
    if (typeof button.click === 'function') button.click();
    else button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return JSON.stringify({ ok: true });
  `)
}

export function prepareChatSendScript(): string {
  return guard(`
    ${renderedChatHelper}
    const uid = window.userInfoStore && window.userInfoStore.curLoginUserInfo && window.userInfoStore.curLoginUserInfo.uid;
    const conversationId = window.conversationStore && window.conversationStore.curConversationId;
    const ids = [...document.querySelectorAll('[data-message-server-id]')].map(n => n.getAttribute('data-message-server-id'));
    return JSON.stringify({ ok: Boolean(uid && conversationId && renderedConversationId === conversationId), uid, conversationId, renderedConversationId, ids });
  `)
}

export function verifyChatSendScript(text: string, previousIds: string[], uid: string, conversationId: string): string {
  return guard(`
    const want = ${JSON.stringify(text)};
    const previous = new Set(${JSON.stringify(previousIds)});
    const current = window.conversationStore && window.conversationStore.curConversationId;
    if (current !== ${JSON.stringify(conversationId)}) return JSON.stringify({ ok: true, verified: false });
    for (const n of document.querySelectorAll('[data-message-server-id]')) {
      const id = n.getAttribute('data-message-server-id');
      if (!id || id === '0' || id.startsWith('-') || previous.has(id) || !(n.innerText || '').replace(/\\s+/g, '').includes(want.replace(/\\s+/g, ''))) continue;
      let f = n[Object.keys(n).find(k => k.startsWith('__reactFiber$'))];
      for (let depth = 0; f && depth < 8; depth++, f = f.return) {
        const m = f.memoizedProps && f.memoizedProps.message;
        if (m && m.serverId === id && m.sender === ${JSON.stringify(uid)} && m.conversationId === current) {
          return JSON.stringify({ ok: true, verified: true, messageId: id });
        }
      }
    }
    return JSON.stringify({ ok: true, verified: false });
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
    // 输入框和旧消息都不能作为新消息已发送的证据；此路径未取得服务端 ID 时保持 uncertain。
    const found = false;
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
    ${renderedChatHelper}
    const title = document.querySelector('${selectorFor('chatTitle').replace(/'/g, "\'")}');
    const idNode = document.querySelector('[data-conversation-id]') || document.querySelector('[data-e2e="chat-header"]');
    return JSON.stringify({
      ok: true,
      conversationId: (idNode && (idNode.getAttribute('data-conversation-id') || idNode.getAttribute('data-id'))) || (window.conversationStore && window.conversationStore.curConversationId) || '',
      renderedConversationId,
      title: (title ? title.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 60)
    });
  `)
}

/** 点开指定会话（不发消息，只切窗口） */
export function findConversationScript(conversationId: string): string {
  return guard(`
    ${conversationHelpers}
    const want = ${JSON.stringify(conversationId)};
    const rows = [...document.querySelectorAll('${selectorFor('chatListRow').replace(/'/g, "\\'")}')];
    return JSON.stringify({ ok: true, hit: rows.some((n) => conversationIdFor(n) === want), rows: rows.length });
  `)
}

export function openConversationScript(conversationId: string, mouseDown = false): string {
  return guard(`
    ${conversationHelpers}
    const want = ${JSON.stringify(conversationId)};
    const rows = [...document.querySelectorAll('${selectorFor('chatListRow').replace(/'/g, "\'")}')];
    const hit = rows.find((n) => conversationIdFor(n) === want);
    if (!hit) return JSON.stringify({ ok: false, reason: 'conversation_not_found', rows: rows.length });
    ${mouseDown ? "hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, buttons: 1 }));" : ''}
    const rect = hit.getBoundingClientRect();
    if (!rect.width || !rect.height) return JSON.stringify({ ok: false, reason: 'conversation_not_visible' });
    return JSON.stringify({ ok: true, clickPoint: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } });
  `)
}

/** 读会话内消息（含发送者、时间、React Fiber + DOM @ 列表、引用） */
export function readMessagesScript(limit = 30): string {
  return guard(`
    const nodes = [...document.querySelectorAll('${selectorFor('chatMessage').replace(/'/g, "\\'")}')];
    const items = nodes.map((n) => {
      let fiber = n[Object.keys(n).find((k) => k.startsWith('__reactFiber$'))];
      let message = null;
      for (let depth = 0; fiber && depth < 10; depth++, fiber = fiber.return) {
        const m = fiber.memoizedProps && fiber.memoizedProps.message;
        if (m && typeof m.serverId === 'string') { message = m; break; }
      }
      const currentId = window.conversationStore && window.conversationStore.curConversationId;
      if (message && currentId && message.conversationId && message.conversationId !== currentId) return null;
      const messageAt = message && message.createdAt instanceof Date ? message.createdAt.toISOString() : null;
      const attrs = {};
      for (const a of n.attributes) attrs[a.name] = String(a.value).slice(0, 80);
      const t = n.querySelector('time, [datetime]');
      const raw = n.innerHTML || '';
      const mentioned = new Set(
        [...n.querySelectorAll('[data-mention-uid]')].map((m) => m.getAttribute('data-mention-uid')).filter(Boolean)
      );
      if (message && Array.isArray(message.mentionedUsers)) {
        for (const u of message.mentionedUsers) if (u) mentioned.add(String(u));
      }
      if (message && message.ext && typeof message.ext['s:mentioned_users'] === 'string') {
        for (const u of message.ext['s:mentioned_users'].split(',')) if (u.trim()) mentioned.add(u.trim());
      }
      const pc = message && message.parsedContent;
      if (pc && Array.isArray(pc.richTextInfos)) {
        for (const r of pc.richTextInfos) {
          if (r && r.infoType === 1 && r.info && r.info.uid) mentioned.add(String(r.info.uid));
        }
      }
      const fiberText = pc && typeof pc.text === 'string' && pc.text.trim() ? pc.text.trim() : '';
      const domText = ((n.innerText || '')).replace(/\\s+/g, ' ').trim();
      const quoteSeq =
        (message && message.referenceInfo && message.referenceInfo.serverId ? String(message.referenceInfo.serverId) : '') ||
        (message && message.ext && message.ext['s:referenced_message_id'] ? String(message.ext['s:referenced_message_id']) : '') ||
        ((n.querySelector('[data-quote-seq]') || {}).getAttribute ? n.querySelector('[data-quote-seq]').getAttribute('data-quote-seq') : '') ||
        '';
      return {
        seq: n.getAttribute('data-message-server-id') || n.getAttribute('data-seq') || n.getAttribute('data-message-id') || attrs['data-id'] || '',
        at: messageAt || (t && (t.getAttribute('datetime') || t.innerText)) || n.getAttribute('data-time') || null,
        senderId: n.getAttribute('data-user-id') || n.getAttribute('data-uid') || (message && message.sender) || '',
        senderName: n.getAttribute('data-nickname') || '',
        text: (fiberText || domText).replace(/\\s+/g, ' ').trim().slice(0, 500),
        mentionedUserIds: [...mentioned],
        quoteSeq,
        mediaKind: /video|视频/.test(raw) ? 'video-card' : /<img/i.test(raw) ? 'image' : ''
      };
    }).filter(Boolean).sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || a.seq.localeCompare(b.seq, 'en', { numeric: true })).slice(-${limit});
    return JSON.stringify({ ok: true, count: items.length, items });
  `)
}

export function readGroupMembersScript(groupId: string): string {
  return guard(`
    const gid = ${JSON.stringify(groupId)};
    const store = window.conversationStore;
    const raw = (store && typeof store.getSortedParticipants === 'function' ? store.getSortedParticipants(gid) : null) || [];
    const items = Array.isArray(raw) ? raw.map((p) => ({
      uid: String((p && (p.userId || p.uid || p.id)) || ''),
      name: String((p && (p.alias || p.nickname || p.name)) || ''),
      role: String((p && p.role) ?? 'member')
    })).filter((p) => p.uid) : [];
    return JSON.stringify({ ok: true, items });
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
      const workId = (join.match(/(?:video|note)\\/(\\d+)/) || [])[1] || '';
      const commentId = n.getAttribute('data-comment-id') || (join.match(/comment[_-]?id=(\\d+)/) || [])[1] || '';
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
  detectChallengeScript,
  readCommentsScript,
  findCommentByIdScript,
  ensureCommentPanelOpenScript,
  prepareCommentReplyScript,
  focusCommentReplyInputScript,
  submitCommentReplyScript,
  verifyCommentSentScript,
  readThreadScript,
  readWorkMetaScript,
  readUserWorksScript,
  readVideoSrcScript,
  scrollChatListTopScript,
  readChatRowsScript,
  focusInputScript,
  prepareChatSendScript,
  submitChatScript,
  verifyChatSendScript,
  submitAndVerifyScript,
  clickByTextScript,
  readCurrentChatScript,
  openConversationScript,
  findConversationScript,
  readMessagesScript,
  readGroupMembersScript,
  readNotificationsScript,
}
