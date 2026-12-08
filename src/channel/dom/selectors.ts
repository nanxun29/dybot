/**
 * 页面选择器集中管理：**只有这个文件可以出现 CSS 选择器**。
 * 每个目标给多个候选（data-e2e → class 前缀 → 语义兜底），
 * 抖音改版时只改这里，不改业务。
 */
export const SELECTORS = {
  loginMarkers: [
    'button:has-text("登录")',
    '[data-e2e="login-button"]',
    '.login-button',
  ],
  captcha: [
    '#captcha_container',
    '[id^="captcha"]',
    'iframe[src*="verify"]',
    'iframe[src*="captcha"]',
  ],
  commentItem: [
    '[data-e2e="comment-item"]',
    '[class*="comment-item"]',
  ],
  commentText: [
    '[class*="comment-content"]',
    '[data-e2e="comment-content"]',
  ],
  commentReplyBtn: [
    '[class*="reply-btn"]',
    '[data-e2e="comment-reply"]',
  ],
  commentInput: [
    '[data-e2e="comment-input"]',
    '.comment-input-container textarea',
    'div[contenteditable="true"]',
  ],
  commentSubmit: [
    '[data-e2e="comment-publish"]',
    'button:has-text("发送")',
  ],
  videoTag: ['video', 'video source'],
  workTitle: [
    '[data-e2e="video-desc"]',
    '[class*="video-info-detail"] h1',
  ],
  workAuthor: [
    '[data-e2e="video-author"]',
    '[class*="author-name"]',
  ],
  chatListRow: [
    '[data-e2e="conversation-item"]',
    '[class*="conversation-item"]',
    '[class*="session-item"]',
  ],
  chatInput: [
    '[data-e2e="chat-input"]',
    'div[contenteditable="true"]',
  ],
  chatSend: [
    '[data-e2e="chat-send"]',
    'button:has-text("发送")',
  ],
  notifyRow: [
    '[data-e2e*="notice"] li',
    '[class*="notice"] [class*="item"]',
  ],
} as const

/** 合成一个可用的选择器字符串（逗号 = 或关系，命中第一个即可） */
export function selectorFor(key: keyof typeof SELECTORS): string {
  return SELECTORS[key].join(', ')
}

/** 选择器健康度：某个关键选择器是否为空（启动自检用，不做真实点击） */
export function selectorReport(): Array<{ key: string; candidates: number }> {
  return Object.entries(SELECTORS).map(([key, list]) => ({ key, candidates: list.length }))
}
