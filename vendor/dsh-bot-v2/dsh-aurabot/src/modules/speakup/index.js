// 内置模块：主动搭话。主人一阵子没找她时，她会在私聊里主动找主人聊几句（群里不会）。

import { createSpeakUp } from '../../features/companion.js'

export default {
  id: 'speakup',
  name: '主动搭话',
  version: '1.0.0',
  description: '主人一阵子没理她时，在私聊里主动找主人说话',
  tab: 'speakup',
  files: ['features/companion.js'],
  setup(api) {
    const { hub, mutes } = api.core
    // 由头可以来自「成长」模块刚学到的东西；模块没在跑就是一个空字符串
    const growth = api.lazy('growth')
    const agency = api.lazy('agency')
    const needs = api.lazy('needs')
    const speakUp = createSpeakUp({ getConfig: api.config, hub, log: api.log, isMuted: (chatId) => mutes.muted(chatId), // 由头优先级：她自己攒着的话 → 刚学到的东西；都没有就允许这轮不开口
    shareProvider: (mode) => agency?.nextIntent?.(mode) || growth?.nextShare?.(mode) || '' })
    // 睡着了就别主动找人了（有「生理需求」模块时才有这个判断）
    api.every(60_000, () => (needs?.sleeping?.() ? undefined : speakUp.tick()), '主动搭话')
    // 真的发出去了才算这次搭话成功：计数、由头都等这个回执
    api.on('activity', (a) => { if (a.kind === 'out') speakUp.noteDelivered(a.chatId) })
    api.route('/speakup/fire', async () => {
      if (!api.config().enabled) return { ok: false, message: '先打开总开关' }
      await speakUp.fire('手动')
      return { ok: true, message: '叫她去找你了' }
    })
    return speakUp
  },
}
