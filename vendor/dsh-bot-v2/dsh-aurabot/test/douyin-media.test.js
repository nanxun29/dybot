import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { createDouyinImAdapter } from '../src/douyin/im-adapter.js'
import { createImAdapterRegistry } from '../src/core/im-adapters.js'
import { createHub } from '../src/chat/hub.js'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { normalize } from '../src/core/config.js'
import { buildWav } from '../src/voice/wav.js'
import { conversationKey, memoryScopeFor } from '../src/chat/im-context.js'
import { createDouyinMedia } from '../src/douyin/im-media.js'
import imagegenModule from '../src/modules/imagegen/index.js'
import stickersModule from '../src/modules/stickers/index.js'
import qqToolsModule from '../src/modules/qq-tools/index.js'
import songModule from '../src/modules/song/index.js'
import douyinBridge from '../src/modules/douyin-bridge/index.js'
import { createSongStudio } from '../src/song/studio.js'
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import https from 'node:https'
for (const [obj,key] of [[net.Socket.prototype,'connect'],[tls,'connect'],[http,'request'],[https,'request'],[globalThis,'fetch']]) test.mock.method(obj,key,() => assert.fail('offline media test attempted network'))

const A = '9007199254740993123', U = '9007199254740993456', T = '0:1:media'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6KgAAAABJRU5ErkJggg==', 'base64')
const URL = 'https://93.184.216.34/image'
const tick = () => new Promise(r => setImmediate(r))
async function until(fn) { for (let i=0;i<200;i++) { if (fn()) return; await tick() } assert.fail('expected media state') }
function fixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-media-'))
  process.env.AURABOT_DATA_DIR = root
  const cfg = normalize({ enabled: true, dryRun: false, workspaceDir: join(root, 'ws'), merge: { enabled: false }, voice: { enabled: false, asr: true }, stickers: { enabled: false }, files: { enabled: true }, douyin: { enabled: true, im: { enabled: true } }, imAccounts: [{ platform: 'douyin', accountId: A, enabled: true, ownerId: U, allow: { private: [], groups: ['777'] } }] })
  const registry = createImAdapterRegistry(), received = [], sends = [], fetches = []
  registry.subscribe(e => { received.push(e) })
  const account = new EventEmitter()
  Object.assign(account, { uid: A, imUid: 'self', login: async () => account.emit('system.online', { platformUid: A }) })
  const contact = { id: U, threadId: T, getHistory: async () => ({ statusCode: 0, messages: [], hasMore: false }), sendMsg: async p => { sends.push(p); return { statusCode: 0, serverMessageId: String(900+sends.length) } } }
  account.pickFriend = id => id === U ? contact : undefined
  account.pickStranger = () => undefined; account.pickGroup = () => undefined
  const protocol = { parseMessageContent: s => JSON.parse(s), decryptImage: b => { assert.equal(Buffer.from(b).toString(), 'encrypted'); return PNG } }
  const media = { loadProtocol: async () => protocol, roots: () => [root], fetchRemote: async (url, opts) => { fetches.push({ url, opts }); return { bytes: PNG, mime: 'image/png' } }, extractAudio: async () => null, ...options.media }
  const im = createDouyinImAdapter({ registry, getConfig: () => cfg, dataDir: root, pollMs: 0, sendTimeoutMs: 10, createClient: async () => ({ ok: true, client: { createAccount: () => account, logout: async () => {} } }), media })
  const target = { platform: 'douyin', accountId: A, conversation: { kind: 'direct', id: T } }
  let seq = 0
  const receive = async (content, extra = {}) => { seq++; account.emit('message', { account, threadId: T, senderUid: U, serverMessageId: String(1000+seq), indexInConversation: String(seq), conversationType: 1, text: 'SDK fallback text', content, ...extra, messageType: 2 }); await im.refresh() }
  return { root, cfg, registry, received, sends, fetches, im, account, contact, protocol, target, receive, send: m => registry.send(target,m), async start() { await im.login({ accountId: A, syncScope: 'sdk-default-all' }); await im.refresh() } }
}

test('installed public SDK contract: rich messages are single objects, byte images and file-upload supported', () => {
  const dts = readFileSync('node_modules/douyin-im/lib/sdk/messaging/message.d.ts','utf8')
  assert.match(dts, /SendableText\[\] \| RichMessage/)
  for (const type of ['image','video','emoji','sticker','file-upload']) assert.ok(dts.includes(`type: '${type}'`))
  assert.match(readFileSync('node_modules/douyin-im/lib/services/index.d.ts','utf8'), /decryptImage.*parseMessageContent/)
})
test('image travels registry to SDK as bounded bytes, not arbitrary SDK path; receipt and request ledger retained', async () => {
  const f=fixture(); await f.start()
  try {
    const message={parts:[{type:'image',data:PNG}],requestId:'image-1'}
    assert.equal((await f.send(message)).status,'confirmed')
    assert.equal(f.sends[0].type,'image'); assert.deepEqual(Buffer.from(f.sends[0].data),PNG)
    await f.send(message); assert.equal(f.sends.length,1)
  } finally { await f.im.dispose() }
})

test('each SDK rich shape is dispatched as one object; mixed and quote-media preflight sends nothing', async () => {
  const f=fixture(); await f.start()
  try {
    const mp4=Buffer.from('000000186674797069736f6d0000000069736f6d','hex')
    const cases=[
      [{type:'emoji',url:URL,displayName:'笑'}, {type:'emoji',url:URL,displayName:'笑'}],
      [{type:'sticker',origin:{platform:'douyin',accountId:A},sticker:{id:'123',static_url:{uri:'resource',url_list:[URL]}}}, {type:'sticker',sticker:{id:'123',static_url:{uri:'resource',url_list:[URL]}}}],
      [{type:'share',work:{itemId:'123',title:'作品'}}, {type:'share',work:{itemId:'123',title:'作品'}}],
      [{type:'photos',work:{itemId:'123',imageCount:2}}, {type:'photos',work:{itemId:'123',imageCount:2}}],
      [{type:'link',link:{url:'https://example.com/',title:'链接'}}, {type:'link',link:{url:'https://example.com/',title:'链接'}}],
      [{type:'file',data:Buffer.from('attachment'),name:'note.txt'}, {type:'file-upload',data:new Uint8Array(Buffer.from('attachment')),name:'note.txt'}],
      [{type:'video',data:mp4,cover:PNG,width:32,height:24}, {type:'video',data:new Uint8Array(mp4),cover:new Uint8Array(PNG),width:32,height:24}],
    ]
    for(const [part,want] of cases) { assert.equal((await f.send({parts:[part]})).status,'confirmed'); assert.deepEqual(f.sends.at(-1),want) }
    const n=f.sends.length
    assert.equal((await f.send({parts:[{type:'text',text:'caption'},{type:'image',data:PNG}]})).code,'MEDIA_COMBINATION_GAP')
    await f.receive({kind:'text',text:'quote me'})
    assert.equal((await f.send({parts:[{type:'image',data:PNG}],replyTo:{messageId:'1001'}})).code,'QUOTE_MEDIA_GAP')
    assert.equal((await f.send({parts:[{type:'text',text:'quote'}],replyTo:{messageId:'other-account-message'}})).code,'QUOTE_NOT_AVAILABLE')
    assert.equal(f.sends.length,n)
  } finally { await f.im.dispose() }
})

test('owner-only Douyin tool sends validated native video cards through the shared hub', async () => {
  const f=fixture(), calls=[]
  let registerTool
  const api={core:{http:{body:async()=>({})},imAdapters:createImAdapterRegistry(),hub:{sendSegments:async (...args)=>{calls.push(args);return {status:'confirmed',messageId:'9001'}}}},config:()=>f.cfg,dataDir:(...parts)=>join(f.root,...parts),tool:fn=>{registerTool=fn},onDispose(){},on(){},route(){},setConfig(){}}
  const im=douyinBridge.setup(api)
  const chat={platform:'douyin',accountId:A,conversation:{kind:'direct',id:T},kind:'private',userId:U,chatId:conversationKey({platform:'douyin',accountId:A,conversation:{kind:'direct',id:T}})}
  try {
    const tools=registerTool({chat,level:'full'})
    assert.equal(tools.length,1)
    assert.equal((await tools[0].execute({video:'https://www.douyin.com/video/1234567890/'})).ok,true)
    assert.equal(calls[0][0],chat.chatId)
    assert.deepEqual(calls[0][1],[{type:'share',data:{work:{itemId:'1234567890'}}}])
    assert.equal((await tools[0].execute({video:'https://v.douyin.com/abc12/'})).ok,true)
    assert.deepEqual(calls[1][1],[{type:'link',data:{link:{url:'https://v.douyin.com/abc12/',title:'抖音视频'}}}])
    assert.equal((await tools[0].execute({video:'https://example.com/video/1234567890'})).ok,false)
    assert.equal(calls.length,2)
    assert.deepEqual(registerTool({chat:{...chat,kind:'group'},level:'full'}),[])
    assert.deepEqual(registerTool({chat:{...chat,userId:'another-user'},level:'full'}),[])
  } finally { await im.dispose() }
})

test('model-selected share tool sends a native video card through the active IM session to the SDK', async () => {
  const f=fixture(); let share=false, registerTool
  const fake=createFakeDsh({brain:async ({callTool})=>{ if(share) await callTool('douyin_share_video',{video:'https://www.douyin.com/share/video/1234567890/'}); return '好，我来分享' }})
  const hub=createHub({dsh:fake.ctx,getConfig:()=>f.cfg,imAdapters:f.registry,log:{info(){},debug(){},warn(){}},onebot:{call(){assert.fail('Douyin called OneBot')}},stickers:{},tts:{}})
  const api={core:{http:{body:async()=>({})},imAdapters:f.registry,hub},config:()=>f.cfg,dataDir:(...parts)=>join(f.root,...parts),tool:fn=>{registerTool=fn},onDispose(){},on(){},route(){},setConfig(){}}
  const moduleIm=douyinBridge.setup(api), off=fake.ctx.on('session/event',hub.onSessionEvent)
  await f.start()
  try {
    await f.receive({kind:'text',text:'先接上私聊'})
    await until(()=>fake.turns.length===1)
    const chat={...f.target,kind:'private',userId:U,chatId:conversationKey(f.target)}
    const tool=registerTool({chat,level:'full'})[0]
    ;[...fake.agents.values()][0].ctx.tools.register(tool)
    share=true
    await f.receive({kind:'text',text:'把这个视频分享给我'})
    await until(()=>fake.turns.length===2)
    const card=f.sends.find(x=>x.type==='share')
    assert.equal(fake.turns[1].toolCalls[0].result.ok,true)
    assert.deepEqual(card,{type:'share',work:{itemId:'1234567890'}})
  } finally { off(); hub.dispose(); fake.dispose(); await moduleIm.dispose(); await f.im.dispose() }
})

test('untrusted/local/oversize/sniff/symlink/traversal/cross-account media is rejected before dispatch', async () => {
  const f=fixture(); await f.start()
  try {
    const outside=join(tmpdir(),'outside-media.png'); writeFileSync(outside,PNG)
    const inside=join(f.root,'ok.png'); writeFileSync(inside,PNG)
    const link=join(f.root,'link.png'); symlinkSync(outside,link)
    const bad=[
      {type:'image',file:outside},{type:'image',file:link},{type:'image',url:'file:///etc/passwd'},
      {type:'image',url:'http://127.0.0.1/x'},{type:'image',url:'https://example.com/x'},
      {type:'image',data:Buffer.alloc(8*1024*1024+1)},{type:'image',data:Buffer.from('not-image')},
      {type:'file',data:PNG,name:'../escape.png'},
      {type:'sticker',origin:{platform:'douyin',accountId:'B'},sticker:{id:'123'}},
      {type:'record',file:inside},
    ]
    for(const part of bad) assert.equal((await f.send({parts:[part]})).status,'failed',part.type)
    assert.equal(f.sends.length,0); assert.equal(f.fetches.length,0)
    assert.equal((await f.send({parts:[{type:'image',file:inside}]})).status,'confirmed')
    assert.ok(f.sends[0].data instanceof Uint8Array)
  } finally { await f.im.dispose() }
})

test('shared photo posts keep a count mismatch metadata-only instead of implying completeness', async () => {
  const f=fixture(); await f.start()
  try {
    await f.receive({kind:'share',share:{itemId:'789012',title:'incomplete'},value:{image_count:3}},{work:{getAccess:async()=>({canDownload:true,media:[{kind:'image',url:URL},{kind:'image',url:URL}]})}})
    const parts=f.received.at(-1).parts
    assert.equal(parts.length,1)
    assert.equal(parts[0].gap,'PHOTO_CONTENT_INCOMPLETE')
    assert.equal(f.fetches.length,0)
  } finally { await f.im.dispose() }
})

test('shared video with SDK download access supplies sampled frames to the IM registry', async () => {
  const mp4=Buffer.from('000000186674797069736f6d0000000069736f6d','hex')
  const f=fixture({media:{fetchRemote:async (url,opts) => { f.fetches.push({url,opts}); return {bytes:mp4,mime:'video/mp4'} },extractFrames:async bytes => { assert.deepEqual(Buffer.from(bytes),mp4); return [{sec:2,data:PNG}] }}})
  await f.start()
  try {
    await f.receive({kind:'share',text:'shared clip',share:{itemId:'123456',title:'测试视频'}},{work:{getAccess:async()=>({canDownload:true,media:[{kind:'video',url:URL}]})}})
    const parts=f.received.at(-1).parts
    assert.match(parts.find(p=>p.type==='share').text,/测试视频/)
    assert.deepEqual(parts.filter(p=>p.type==='image').map(p=>Buffer.from(p.data)),[PNG])
    assert.equal(f.fetches.at(-1).url,URL)
    assert.equal(parts.find(p=>p.type==='image').mediaOrigin.kind,'video-frame')
  } finally { await f.im.dispose() }
})

test('share without SDK download permission stays metadata-only and never fetches its URL', async () => {
  const f=fixture({media:{fetchRemote:async () => { f.fetches.push('unexpected'); assert.fail('download requires SDK permission') }}})
  await f.start()
  try {
    await f.receive({kind:'share',share:{itemId:'123456',title:'restricted'}} ,{work:{getAccess:async()=>({canDownload:false,media:[{kind:'video',url:URL}]})}})
    const share=f.received.at(-1).parts[0]
    assert.equal(share.gap,'VIDEO_ACCESS_UNAVAILABLE')
    assert.match(share.text,/VIDEO_ACCESS_UNAVAILABLE/)
    assert.equal(f.fetches.length,0)
  } finally { await f.im.dispose() }
})

test('emoji prefers an absolute CDN URL over its relative SDK uri', async () => {
  const f=fixture(); await f.start()
  try {
    const raw=JSON.stringify({
      aweType:500, display_name:'[微笑]', image_id:'123', package_id:0,
      url:{uri:'joker/weshine/sticker.gif',url_list:['https://p26-sign.douyinpic.com/obj/joker/weshine/sticker.gif?sig=fixture']},
    })
    await f.receive({kind:'emoji',text:'[微笑]',aweType:500,url:'joker/weshine/sticker.gif'}, {rawContent:raw})
    const part=f.received.at(-1).parts[0]
    assert.equal(part.type,'emoji')
    assert.ok(part.data instanceof Uint8Array, part.text)
    assert.deepEqual(Buffer.from(part.data),PNG)
    assert.equal(f.fetches[0].url,'https://p26-sign.douyinpic.com/obj/joker/weshine/sticker.gif?sig=fixture')
  } finally { await f.im.dispose() }
})

test('SDK emoji URL becomes validated image bytes; missing URL preserves the display name', async () => {
  const f=fixture(); await f.start()
  try {
    await f.receive({kind:'emoji',text:'大笑',url:URL})
    assert.equal(f.received.at(-1).parts[0].type,'emoji')
    assert.deepEqual(Buffer.from(f.received.at(-1).parts[0].data),PNG)
    const media=createDouyinMedia({fetchRemote:async()=>assert.fail('missing URL must not fetch')})
    const fallback=await media.receive({content:{kind:'emoji',text:'皱眉',url:''}})
    assert.match(fallback[0].text,/皱眉/)
    assert.equal(fallback[0].gap,'EMOJI_SOURCE_UNAVAILABLE')
  } finally { await f.im.dispose() }
})

test('collected animated sticker resolves from the SDK sticker list and sends sampled frames to vision', async () => {
  const gif=Buffer.from('47494638396101000100800000','hex')
  const f=fixture({media:{fetchRemote:async (url,opts) => { f.fetches.push({url,opts}); return {bytes:gif,mime:'image/gif'} },extractFrames:async data => { assert.deepEqual(Buffer.from(data),gif); return [{sec:0,data:PNG},{sec:1,data:PNG}] }}})
  let lists=0
  f.account.getCachedCollectedEmojis=()=>undefined
  f.account.getCollectedEmojis=async options=>{lists++;assert.equal(options.firstPage,true);return {page:{stickers:[{id:321,origin_package_id:55,animate_url:{url_list:[URL]}}],hasMore:false,nextCursor:''}}}
  await f.start()
  try {
    await f.receive({kind:'emoji',text:'派对',url:'',aweType:501,value:{image_id:321,package_id:55}})
    const parts=f.received.at(-1).parts.filter(p=>p.type==='emoji')
    assert.equal(lists,1)
    assert.equal(parts.length,2)
    assert.equal(parts[0].mediaOrigin.kind,'emoji-frame')
    assert.equal(f.fetches.at(-1).url,URL)
    assert.deepEqual(parts.map(p=>Buffer.from(p.data)),[PNG,PNG])
  } finally { await f.im.dispose() }
})

test('SDK parsed image/audio kind wins over its text; encrypted bytes are decrypted before shared hub observation', async () => {
  const wav=buildWav(Int16Array.from([0,100,-100,0]),16000), mp4=Buffer.from('000000186674797069736f6d0000000069736f6d','hex'), gif=Buffer.from('47494638396101000100800000','hex'), videoUrl='https://93.184.216.34/video', stickerUrl='https://93.184.216.34/sticker', admitted=[], activities=[], asr=[]
  const f=fixture({media:{fetchRemote:async (url,opts) => opts.encrypted ? {bytes:Buffer.from('encrypted'),mime:'application/octet-stream'} : url.endsWith('/audio') ? {bytes:wav,mime:'audio/wav'} : url === videoUrl ? {bytes:mp4,mime:'video/mp4'} : url === stickerUrl ? {bytes:gif,mime:'image/gif'} : {bytes:PNG,mime:'image/png'},extractFrames:async data => Buffer.from(data).equals(gif) ? [{sec:0,data:PNG},{sec:1,data:PNG}] : [{sec:2,data:PNG}],extractAudio:async () => wav}})
  const fake=createFakeDsh({brain:async () => '看到了'})
  fake.ctx.attachments={admitPromptContent:async c => { admitted.push(c); return c }}
  const get=fake.ctx.get.bind(fake.ctx)
  fake.ctx.get=k => k==='speechToText' ? {resolve:({audio}) => {asr.push(audio); return {audio}},transcribe:async () => ({text:'今天的真实音频fixture'})} : get(k)
  const hub=createHub({dsh:fake.ctx,getConfig:()=>f.cfg,imAdapters:f.registry,log:{info(){},debug(){},warn(){}},onebot:{call(){assert.fail('Douyin called OneBot')}},stickers:{},tts:{},onActivity:e=>activities.push(e)})
  const off=fake.ctx.on('session/event',hub.onSessionEvent)
  await f.start()
  try {
    await f.receive({kind:'image',text:'this is NOT text',image:{skey:'ab'.repeat(32),originUrls:[URL],largeUrls:[],mediumUrls:[],thumbUrls:[]}})
    await until(()=>fake.turns.length===1)
    assert.equal(f.received[0].parts[0].type,'image')
    assert.deepEqual(Buffer.from(f.received[0].parts[0].data),PNG)
    assert.equal(admitted[0].find(x=>x.type==='image').data,PNG.toString('base64'))
    await until(()=>f.sends.length===1)
    await f.receive({kind:'audio',text:'not transcript',audio:{urls:['https://93.184.216.34/audio'],uri:''}})
    await until(()=>fake.turns.length===2)
    assert.ok(asr[0], JSON.stringify({parts:f.received.at(-1).parts,voice:f.cfg.voice,turn:fake.turns[1]}))
    assert.deepEqual(Buffer.from(asr[0]),wav)
    assert.match(fake.turns[1].userText,/今天的真实音频fixture/)
    assert.doesNotMatch(fake.turns[1].userText,/not transcript/)
    assert.ok(activities.find(e=>e.kind==='in' && e.mediaOrigin?.[0]?.kind==='audio'))
    await f.receive({kind:'share',share:{itemId:'123456',title:'视频视觉fixture'}},{work:{getAccess:async()=>({canDownload:true,media:[{kind:'video',url:videoUrl}]})}})
    await until(()=>fake.turns.length===3)
    assert.match(fake.turns[2].userText,/视频视觉fixture/)
    assert.equal(admitted.length,2)
    assert.equal(admitted.at(-1).filter(x=>x.type==='image').length,1)
    assert.equal(admitted.at(-1).find(x=>x.type==='image').data,PNG.toString('base64'))
    assert.deepEqual(Buffer.from(asr[1]),wav)
    assert.match(fake.turns[2].userText,/今天的真实音频fixture/)
    assert.ok(activities.some(e=>e.kind==='in' && e.mediaOrigin?.some(x=>x.kind==='video-frame')))
    await f.receive({kind:'share',share:{itemId:'789012',title:'图文视觉fixture'},value:{image_count:2}},{work:{getAccess:async()=>({canDownload:true,media:[{kind:'image',url:'https://93.184.216.34/photo-1'},{kind:'image',url:'https://93.184.216.34/photo-2'}]})}})
    await until(()=>fake.turns.length===4)
    assert.match(fake.turns[3].userText,/图文视觉fixture/)
    assert.equal(admitted.at(-1).filter(x=>x.type==='image').length,2)
    assert.ok(activities.some(e=>e.kind==='in' && e.mediaOrigin?.some(x=>x.kind==='photo-image')))
    f.account.getCachedCollectedEmojis=()=>({stickers:[{id:321,origin_package_id:55,animate_url:{url_list:[stickerUrl]}}]})
    await f.receive({kind:'emoji',text:'派对',url:'',aweType:501,value:{image_id:321,package_id:55}})
    await until(()=>fake.turns.length===5)
    assert.equal(admitted.at(-1).filter(x=>x.type==='image').length,2)
    assert.match(fake.turns[4].userText,/动图表情画面/)
  } finally {off();hub.dispose();fake.dispose();await f.im.dispose()}
})

function moduleApi(f, hub, events=[]) {
  const factories=[]
  return {factories, config:()=>f.cfg, log:{info(){},debug(){},warn(){}}, dsh:{get(){}}, lazy:()=>({addEvent:e=>events.push(e)}), tool:fn=>factories.push(fn), route(){}, rule(){}, emit(){}, core:{hub,local:{active:k=>k==='image',call:async()=>PNG},http:{}}}
}
test('Douyin hub sends an animated sticker as intact image bytes through the SDK', async () => {
  const f=fixture(); f.cfg.stickers.enabled=true
  const gif=Buffer.from('47494638396101000100800000','hex'), dir=join(f.root,'stickers')
  mkdirSync(dir,{recursive:true}); writeFileSync(join(dir,'dance.gif'),gif)
  const item={file:'dance.gif',name:'派对',md5:'0123456789abcdef'}
  const fake=createFakeDsh({brain:async()=> '<sticker:派对>'})
  const hub=createHub({dsh:fake.ctx,getConfig:()=>f.cfg,imAdapters:f.registry,log:{info(){},debug(){},warn(){}},onebot:{call(){assert.fail('Douyin called OneBot')}},stickers:{match:()=>item,markUsed(){}},tts:{}})
  const off=fake.ctx.on('session/event',hub.onSessionEvent)
  await f.start()
  try {
    await f.receive({kind:'text',text:'发个表情吧'})
    await until(()=>f.sends.length===1)
    assert.equal(f.sends[0].type,'image')
    assert.deepEqual(Buffer.from(f.sends[0].data),gif)
  } finally { off(); hub.dispose(); fake.dispose(); await f.im.dispose() }
})

test('media tool callers require confirmed delivery before success/events, with complete memory chat and scope', async () => {
  const f=fixture(), events=[]
  f.cfg.imageGen.enabled=true; f.cfg.imageGen.ownerOnly=false
  f.cfg.stickers.enabled=true
  let receipt={status:'uncertain'}
  const chat={...f.target,chatId:conversationKey(f.target),kind:'private',userId:U}
  const hub={sendSegments:async()=>receipt,sendSticker:async()=>receipt,sendFile:async()=>receipt,canSeeImages:async()=>false}
  const api=moduleApi(f,hub,events)
  imagegenModule.setup(api); stickersModule.setup(api); qqToolsModule.setup(api)
  const tools=api.factories.flatMap(fn=>fn({chat,level:'full',sessionId:'s'}))
  const draw=tools.find(t=>t.name==='qq_draw_image'), sticker=tools.find(t=>t.name==='qq_send_sticker'), file=tools.find(t=>t.name==='qq_send_file')
  assert.equal((await draw.execute({prompt:'猫'})).ok,false)
  assert.equal((await sticker.execute({name:'猫'})).ok,false)
  assert.equal((await file.execute({file:'/not-read',name:'attachment'})).ok,false)
  assert.equal(events.length,0)
  receipt={status:'failed',code:'SDK_CONTENT_REJECTED'}
  assert.equal((await draw.execute({prompt:'猫'})).ok,false); assert.equal(events.length,0)
  receipt={status:'confirmed',messageId:'123'}
  assert.equal((await draw.execute({prompt:'猫'})).ok,true)
  assert.equal(events.length,1); assert.deepEqual(events[0].chat,chat); assert.deepEqual(events[0].scope,memoryScopeFor(chat))
})

test('song nativeVoice capability is checked before any expensive status/generation and preserves origin callback seam', () => {
  const f=fixture(); f.cfg.song.enabled=true
  let captures=0
  const studio=createSongStudio({getConfig:()=>f.cfg,log:{info(){},warn(){}},supportsNativeVoice:()=>false,captureDelivery:()=>{captures++; return {valid:()=>true}}})
  assert.equal(studio.request({song:'test',chatId:conversationKey(f.target)}).code,'NATIVE_VOICE_GAP')
  assert.equal(captures,0)
  assert.equal(studio.status().queue.length,0)
})
