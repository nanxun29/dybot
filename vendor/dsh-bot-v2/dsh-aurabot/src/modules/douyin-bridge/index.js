// 抖音消息桥：账号登录、消息恢复与收发只经过通用 IM registry；浏览器行为由 douyin 模块负责。

import { createDouyinImAdapter } from '../../douyin/im-adapter.js'
import { dataDir } from '../../core/store.js'
import { workspaceDirOf } from '../../chat/hub.js'
import { defineTool, str } from '../../tools/tools.js'
import { deliveryConfirmed } from '../../chat/im-context.js'
import { randomUUID } from 'node:crypto'

function douyinWorkId(value) {
  const text=String(value ?? '').trim()
  if (/^\d{1,40}$/.test(text)) return text
  if (!text || text.length>2048) return ''
  try {
    const u=new URL(text)
    if (u.protocol!=='https:' || !['douyin.com','www.douyin.com'].includes(u.hostname) || u.username || u.password || (u.port && u.port!=='443')) return ''
    return u.pathname.match(/\/(?:video|share\/video)\/(\d{1,40})(?:\/|$)/)?.[1] || ''
  } catch { return '' }
}

function douyinShortLink(value) {
  const text=String(value ?? '').trim()
  if (!text || text.length>2048) return ''
  try {
    const u=new URL(text)
    return u.protocol==='https:' && u.hostname==='v.douyin.com' && !u.username && !u.password && (!u.port || u.port==='443') && u.pathname.length>1 ? u.href : ''
  } catch { return '' }
}

export default {
  id: 'douyin-bridge',
  name: '抖音消息桥',
  version: '1.0.0',
  description: '通过共享 IM 会话接入抖音私信和群聊；主人可发送原生视频分享卡片；不负责浏览器操作。',
  files: ['douyin/im-sdk.js', 'douyin/im-adapter.js', 'douyin/im-media.js'],
  setup(api) {
    const { http } = api.core
    const im = createDouyinImAdapter({
      getConfig: api.config,
      registry: api.core.imAdapters,
      dataDir: () => api.dataDir('im-sdk'),
      media: {
        roots: () => ['imagegen', 'stickers', 'songs'].map(d => dataDir(d)).concat(workspaceDirOf(api.config()), api.config().files?.dirs || []),
      },
    })
    api.tool(({ chat, level }) => {
      const cfg=api.config()
      const ownerRow=cfg.imAccounts?.find(a=>a?.platform==='douyin' && String(a.accountId)===String(chat?.accountId) && a.enabled===true)
      if (cfg.enabled!==true || cfg.douyin?.enabled!==true || cfg.douyin?.im?.enabled!==true || typeof api.core.hub?.sendSegments!=='function' || level!=='full' || chat?.platform!=='douyin' || chat.kind!=='private' || !ownerRow?.ownerId || String(ownerRow.ownerId)!==String(chat.userId)) return []
      return [defineTool({
        name:'douyin_share_video',
        description:'把用户提供的抖音视频发到当前私聊：作品编号/作品长链接生成原生分享卡片，v.douyin.com 短链接以视频链接卡片转发。不搜索或猜测作品。',
        properties:{video:str('抖音作品编号、https://www.douyin.com/video/编号 长链接，或 https://v.douyin.com/... 短链接')},
        required:['video'],
        execute:async ({video}) => {
          const current=api.config()
          const row=current.imAccounts?.find(a=>a?.platform==='douyin' && String(a.accountId)===String(chat.accountId) && a.enabled===true)
          if (current.enabled!==true || current.douyin?.enabled!==true || current.douyin?.im?.enabled!==true || !row?.ownerId || String(row.ownerId)!==String(chat.userId)) return {ok:false,message:'当前聊天没有分享权限'}
          const itemId=douyinWorkId(video), shortUrl=douyinShortLink(video)
          if (!itemId && !shortUrl) return {ok:false,message:'请提供抖音作品编号、作品长链接，或 v.douyin.com 短链接'}
          const segment=itemId ? {type:'share',data:{work:{itemId}}} : {type:'link',data:{link:{url:shortUrl,title:'抖音视频'}}}
          const result=await api.core.hub.sendSegments(chat.chatId,[segment],`抖音视频 ${itemId || '短链接'}`,{requestId:randomUUID()})
          if (!deliveryConfirmed(result,chat)) return {ok:false,status:result?.status || 'failed',code:result?.code,message:result?.status==='uncertain'?'分享回执尚未确认；先检查聊天记录，再决定是否重发':'视频分享卡片没有发出'}
          return {ok:true,message:itemId ? `抖音视频分享卡片已发送：${itemId}` : '抖音视频链接卡片已发送'}
        },
      })]
    })
    api.onDispose(() => im.dispose())
    api.on('config', () => im.reconcile())
    api.route('/douyin/im/state', async () => im.state())
    api.route('/douyin/im/login', async req => im.login(await http.body(req).catch(() => ({}))))
    api.route('/douyin/im/logout', async () => im.logout())
    api.route('/douyin/im/continue', async req => im.continueLogin(await http.body(req).catch(() => ({}))))
    // 面板：把 Ego Lite 里已经登录的抖音号登记成 IM 账号。只写 imAccounts，不在这里登录。
    api.route('/douyin/im/account', async req => {
      const b = await http.body(req).catch(() => ({}))
      const accountId = String(b?.accountId ?? '').trim()
      const ownerId = String(b?.ownerId ?? '').trim()
      if (!/^\d{1,40}$/.test(accountId)) return { ok: false, message: '抖音账号 uid 要是纯数字（可以点「用 Ego Lite 的账号」自动填）' }
      if (ownerId && !/^\d{1,40}$/.test(ownerId)) return { ok: false, message: '主人 uid 要是纯数字' }
      const ids = v => (Array.isArray(v) ? v : String(v ?? '').split(/[\s,，]+/)).map(x => String(x).trim()).filter(x => /^\d{1,40}$/.test(x))
      api.setConfig(cur => {
        const rest = (cur.imAccounts || []).filter(a => a?.platform !== 'douyin')
        return {
          ...cur,
          douyin: { ...cur.douyin, im: { ...(cur.douyin?.im || {}), enabled: true } },
          imAccounts: [...rest, { platform: 'douyin', accountId, enabled: true, ownerId, allow: { private: ids(b?.private), groups: ids(b?.groups) } }],
        }
      })
      return { ok: true, message: `已登记抖音账号 ${accountId}，消息桥打开；接着点「扫码登录」` }
    })
    void im.restore()
    return im
  },
}
