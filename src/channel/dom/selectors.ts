/**
 * 页面选择器集中管理：**只有这个文件可以出现 CSS 选择器**。
 *
 * 取值来源（不是猜的）：可运行参考实现里真机验证过的选择器
 * - `research/vendor/dsh-douyin/bridge/cdp-bridge.js`（评论列表项/会话项）
 * - `research/vendor/dsh-douyin/lib/service.js`（data-e2e="comment-item" 等）
 * - `research/vendor/dsh-bot-v2/dsh-aurabot/src/douyin/site.js`（页内接口与元素）
 *
 * 多个候选按「data-e2e → class 前缀 → 语义兜底」排序；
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
  // dsh-douyin/bridge/cdp-bridge.js 原始写法，一字不差
  commentItem: [
    '[data-e2e="comment-item"]',
    '[class*="comment-item"]',
    '[class*="CommentItem"]',
  ],
  commentList: ['[data-e2e="comment-list"]'],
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
    '[class*="comment-input"] div[contenteditable="true"]',
    'div[contenteditable="true"]',
  ],
  commentSubmit: [
    '[data-e2e="comment-publish"]',
    'button:has-text("发送")',
  ],
  // dsh-douyin/bridge/cdp-bridge.js 用 querySelectorAll('video,audio') 探测播放器
  videoTag: ['video', 'video source', 'audio'],
  workTitle: [
    '[data-e2e="video-desc"]',
    '[class*="video-info-detail"] h1',
  ],
  workAuthor: [
    '[data-e2e="video-author"]',
    '[class*="author-name"]',
  ],
  // dsh-douyin：会话项 + 私信入口（im-entry）
  chatListRow: [
    '[data-e2e="conversation-item"]',
    '[data-e2e="listDlgTest-container"] [class*="conversation"]',
    '[class*="conversation-item"]',
    '[class*="session-item"]',
  ],
  chatEntry: ['[data-e2e="im-entry"]'],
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
