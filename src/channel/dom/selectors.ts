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
    '[data-e2e="login-button"]',
    '.login-button',
    '[data-e2e="login-guide"]',
  ],
  captcha: [
    '#captcha_container',
    '[id^="captcha"]',
    'iframe[src*="verify"]',
    'iframe[src*="captcha"]',
    '[class*="verify_sms"]',
    '[class*="second_verification"]',
    '[id^="login-full-panel"]',
    '[class*="login-full-panel"]',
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
    '[class*="comment"] button[class*="submit"]',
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
    '.e2e-send-msg-btn',
    '[data-e2e="chat-send"]',
    '[class*="chat"] button[class*="send"]',
  ],
  notifyRow: [
    '[data-e2e="notice-item"]',
    '[data-e2e*="notice"] li',
    '[class*="notice"] [class*="item"]',
  ],
  // 会话内消息气泡（data-e2e 来自 dsh-douyin 的聊天页写法；无则退化到 class）
  chatMessage: [
    '[data-message-server-id]',
    '[data-e2e="chat-message"]',
    '[class*="message-item"]',
    '[class*="msg-item"]',
  ],
  chatTitle: [
    '[data-e2e="chat-title"]',
    '[class*="chat-title"]',
    '[class*="conversation-title"]',
  ],
  /** 群成员标识（群聊页右侧成员列表/头像） */
  groupMember: [
    '[data-e2e="group-member"]',
    '[class*="member-item"]',
  ],
} as const

const NON_CSS = /:has-text\(|:contains\(/

/**
 * 合成一个可用的选择器字符串（逗号 = 或关系，命中第一个即可）。
 * **非标准伪类必须剔除**——`:has-text()` 会让 querySelector 直接抛 SyntaxError，
 * 一个坏候选能拖死整个选择器组（之前登录态检测就是这么一直失败的）。
 */
export function selectorFor(key: keyof typeof SELECTORS): string {
  const cssOnly = (SELECTORS[key] as readonly string[]).filter((s) => !NON_CSS.test(s))
  return cssOnly.length ? cssOnly.join(', ') : '*'
}

/** 需要按文本兜底的关键词（脚本里遍历元素 innerText 匹配，不塞进 CSS） */
export const TEXT_MATCH: Partial<Record<keyof typeof SELECTORS, string[]>> = {
  commentSubmit: ['发送', '发布'],
  chatSend: [
    '.e2e-send-msg-btn','发送'],
  loginMarkers: ['登录', '扫码登录'],
}

/** 选择器健康度：某个关键选择器是否为空（启动自检用，不做真实点击） */
export function selectorReport(): Array<{ key: string; candidates: number }> {
  return Object.entries(SELECTORS).map(([key, list]) => ({ key, candidates: list.length }))
}
