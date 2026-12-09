/**
 * 页面结构探针（V9 / V4 / V2 / V3 的取证工具）。
 *
 * 用法（目标机上，账号已登录，CDP 已开）：
 *   node --experimental-strip-types probes/page-shape.ts --endpoint http://127.0.0.1:9222 --preset login
 *   ... --preset notify      # 通知面板结构（Owner 字段完整性）
 *   ... --preset comments    # 当前视频的评论结构（text_extra / 楼中楼）
 *   ... --preset groups      # 私信/群列表结构（群 ID、成员、@）
 *
 * 设计原则：**拿不到就报 found:false + reason，不猜、不抛异常**。
 * 输出的 JSON 直接贴进 docs/probes.md 作为证据。
 */
import { CdpClient } from '../src/channel/cdp/client.ts'

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

const PRESETS: Record<string, string> = {
  login: `(() => {
    const txt = document.body ? document.body.innerText.slice(0, 400) : '';
    const has = (s) => txt.includes(s);
    return JSON.stringify({
      url: location.href,
      title: document.title,
      loggedIn: !has('登录') && !has('扫码'),
      needCaptcha: Boolean(document.querySelector('#captcha_container, [id^=captcha], iframe[src*=verify]')),
      avatar: Boolean(document.querySelector('[data-e2e=user-avatar], img[class*=avatar]')),
      sample: txt.slice(0, 120)
    });
  })()`,
  notify: `(() => {
    // 评论区/通知面板结构：覆盖新版主站浮层与个人主页通知页
    const panel = document.querySelector('[data-e2e="listDlgTest-container"]');
    const nodes = [
      ...(panel ? [...panel.querySelectorAll(':scope > div:nth-child(2) > div')] : []),
      ...document.querySelectorAll('[data-e2e*=notice] li, [class*=notice] [class*=item], [class*=notification] li'),
    ].slice(0, 8);
    return JSON.stringify({
      found: nodes.length > 0,
      url: location.href,
      hasListDlgPanel: Boolean(panel),
      count: nodes.length,
      reason: nodes.length ? '' : '未匹配到通知节点：需要人工确认面板是否已打开',
      items: nodes.map((n) => ({
        text: (n.innerText || '').replace(/\\s+/g, ' ').slice(0, 120),
        attrs: [...n.attributes].reduce((a, x) => (a[x.name] = x.value.slice(0, 60), a), {}),
        links: [...n.querySelectorAll('a')].map((a) => a.getAttribute('href')).slice(0, 3),
        hasCommentId: /comment[_-]?id|commentId/i.test(n.innerHTML),
        hasAwemeId: /aweme|video\\/\\d{6,}|modal_id=\\d{6,}/i.test(n.innerHTML)
      }))
    });
  })()`,
  comments: `(() => {
    const items = [...document.querySelectorAll('[data-e2e=comment-item], [class*=comment-item]')].slice(0, 5);
    return JSON.stringify({
      found: items.length > 0,
      url: location.href,
      reason: items.length ? '' : '未匹配到评论节点：需要先打开视频并展开评论区',
      items: items.map((n) => ({
        text: (n.innerText || '').replace(/\\s+/g, ' ').slice(0, 160),
        hasTextExtra: /text_extra|mentioned/i.test(n.innerHTML),
        replyCountText: (n.innerText || '').match(/(\\d+)\\s*条回复/)?.[1] ?? null,
        hasReplyBtn: Boolean(n.querySelector('[class*=reply]')),
        attrs: [...n.attributes].reduce((a, x) => (a[x.name] = x.value.slice(0, 60), a), {})
      }))
    });
  })()`,
  groups: `(() => {
    const rows = [...document.querySelectorAll('[data-e2e="conversation-item"], [class*=conversation] li, [class*=session-item]')].slice(0, 15);
    const items = rows.map((n) => {
      const fKey = Object.keys(n).find((k) => k.startsWith('__reactFiber$'));
      let fiber = fKey ? n[fKey] : null;
      let conv = null;
      for (let d = 0; fiber && d < 8; d++, fiber = fiber.return) {
        if (fiber.memoizedProps && fiber.memoizedProps.conversation && fiber.memoizedProps.conversation.id) {
          conv = fiber.memoizedProps.conversation;
          break;
        }
      }
      return {
        nativeId: conv ? conv.id : (n.getAttribute('data-conversation-id') || ''),
        conversationType: conv ? conv.type : null,
        isGroup: conv ? conv.type === 2 : /群|group/i.test(n.innerHTML),
        memberCount: conv && typeof conv.memberCount === 'number' ? conv.memberCount : null,
        text: (n.innerText || '').replace(/\\s+/g, ' ').slice(0, 100),
      };
    });
    const store = window.conversationStore;
    return JSON.stringify({
      found: items.length > 0,
      url: location.href,
      totalRows: items.length,
      groupCount: items.filter((x) => x.isGroup).length,
      hasFetchParticipants: Boolean(store && typeof store.fetchParticipants === 'function'),
      hasGroupNumberMap: Boolean(store && store.groupNumberMap),
      reason: items.length ? '' : '未匹配到会话列表：需要先打开 /chat',
      groups: items.filter((x) => x.isGroup).slice(0, 5),
      sample: items.slice(0, 5)
    });
  })()`,
}

async function main(): Promise<void> {
  const endpoint = arg('endpoint', 'http://127.0.0.1:9222')!
  const preset = arg('preset', 'login')!
  const targetUrl = arg('target-url') ?? (preset === 'groups' ? '/chat' : undefined)
  const expression = PRESETS[preset]
  if (!expression) throw new Error(`未知 preset：${preset}（可选：${Object.keys(PRESETS).join(', ')}）`)

  const { client, target } = await CdpClient.connect(endpoint, { targetUrlIncludes: targetUrl })
  try {
    const res = (await client.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: string }; exceptionDetails?: { text?: string } }

    if (res.exceptionDetails) {
      console.log(JSON.stringify({ preset, targetUrl: target.url, verdict: 'eval_error', detail: res.exceptionDetails.text }, null, 2))
      process.exitCode = 1
      return
    }
    const value = res.result?.value
    console.log(JSON.stringify({ preset, targetUrl: target.url, verdict: 'ok', data: value ? JSON.parse(value) : null }, null, 2))
  } finally {
    client.close()
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ verdict: 'probe_failed', error: (e as Error).message }, null, 2))
  process.exitCode = 1
})
