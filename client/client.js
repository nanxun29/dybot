// 抖音分身 · DSH 网页侧边栏嵌入面板（零构建，直接复用 DSH 的 react 与 slots）
// 视觉跟随 DSH 主题变量（--dsw-alias-* / --dsh-*），自动适配亮/暗色；
// 鉴权：在 DSH 内通过同源登录态直接免输密码；未登录或外部环境按需使用管理员令牌（sessionStorage）。

window.__ModuleLoader__.load({
  id: 'dsh-aurabot-douyin',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const { useState, useEffect, useCallback, useMemo, useRef, Fragment } = React
    const h = React.createElement
    const inject = ['slots']
    const PANEL_ID = 'douyin'
    const API = '/api/douyin'
    const TOKEN_KEY = 'dybo_token'

    // ---------------- 工具 ----------------
    const cx = (...xs) => xs.filter(Boolean).join(' ')
    const clone = (v) => JSON.parse(JSON.stringify(v))
    const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)
    const setPath = (obj, path, val) => {
      const next = clone(obj)
      let cur = next
      const ks = path.split('.')
      for (let i = 0; i < ks.length - 1; i++) {
        if (cur[ks[i]] == null || typeof cur[ks[i]] !== 'object') cur[ks[i]] = {}
        cur = cur[ks[i]]
      }
      cur[ks[ks.length - 1]] = val
      return next
    }
    const fmtTime = (t) => {
      if (!t) return '—'
      const d = new Date(t)
      return Number.isNaN(d.getTime()) ? String(t) : d.toLocaleString('zh-CN', { hour12: false })
    }
    const splitList = (s) =>
      String(s || '')
        .split(/[\n,，\s]+/)
        .map((x) => x.trim())
        .filter(Boolean)
    const joinList = (arr) => (Array.isArray(arr) ? arr.join(', ') : '')

    const getSavedToken = () => {
      try { return sessionStorage.getItem(TOKEN_KEY) || '' } catch { return '' }
    }
    const saveToken = (v) => {
      try {
        if (v) sessionStorage.setItem(TOKEN_KEY, v)
        else sessionStorage.removeItem(TOKEN_KEY)
      } catch {}
    }

    async function api(path, opt) {
      const opts = opt || {}
      const headers = Object.assign({}, opts.headers || {})
      const tok = getSavedToken()
      if (tok) headers['x-dybo-token'] = tok
      const res = await fetch(API + path, Object.assign({ cache: 'no-store', credentials: 'same-origin' }, opts, { headers }))
      const text = await res.text()
      let body = null
      try { body = text ? JSON.parse(text) : null } catch { body = text }
      if (!res.ok) {
        const msg =
          (body && typeof body === 'object' && (body.error || (Array.isArray(body.errors) && body.errors[0] && body.errors[0].message))) ||
          'HTTP ' + res.status
        const err = new Error(String(msg))
        err.status = res.status
        throw err
      }
      return body
    }

    // ---------------- 作用域样式（只注入一次） ----------------
    const CSS = `
.dy-root{--dy-accent:#3d7fd6;--dy-accent-2:#1d3b6f;--dy-tint:rgba(61,127,214,.10);--dy-tint-2:rgba(61,127,214,.18);
  --dy-text:var(--dsw-alias-label-primary,#1f2328);--dy-sub:var(--dsw-alias-label-secondary,#57606a);--dy-dim:var(--dsw-alias-label-tertiary,#8b949e);
  --dy-bg:var(--dsw-alias-bg-base,#fff);--dy-card:var(--dsw-alias-bg-layer-1,var(--dsw-alias-card-fill,#fff));--dy-card-2:var(--dsw-alias-bg-layer-2,#f6f8fa);
  --dy-line:var(--dsw-alias-border-l1,rgba(0,0,0,.09));--dy-line-2:var(--dsw-alias-border-l2,rgba(0,0,0,.15));
  --dy-ok:var(--dsw-alias-state-done-primary,var(--dsw-alias-state-success-primary,#1a7f37));
  --dy-warn:var(--dsw-alias-state-warn-primary,#bf8700);
  --dy-err:var(--dsw-alias-state-error-primary,#cf222e);
  --dy-hover:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));
  height:100%;overflow:auto;background:var(--dy-bg);color:var(--dy-text);font-size:13px;line-height:1.6;
  padding:var(--dsh-frame-top-clearance,20px) 0 56px;box-sizing:border-box;font-family:var(--dsh-font-family-text,system-ui,-apple-system,sans-serif)}
body[data-ds-dark-theme] .dy-root{--dy-accent:#6aa6ef;--dy-accent-2:#9cc4f5;--dy-tint:rgba(106,166,239,.12);--dy-tint-2:rgba(106,166,239,.22);--dy-card-2:rgba(255,255,255,.04);--dy-line:rgba(255,255,255,.10);--dy-line-2:rgba(255,255,255,.18)}
.dy-wrap{max-width:1080px;margin:0 auto;padding:0 24px}
.dy-hero{display:flex;align-items:center;gap:16px;padding:18px 20px;border-radius:16px;border:1px solid var(--dy-line);
  background:linear-gradient(125deg,var(--dy-tint-2),var(--dy-tint) 45%,transparent 80%),var(--dy-card);flex-wrap:wrap}
.dy-badge{width:52px;height:52px;border-radius:14px;display:flex;align-items:center;justify-content:center;
  background:var(--dy-accent);color:#fff;flex:none;box-shadow:0 4px 14px rgba(61,127,214,.28)}
.dy-hero-main{flex:1;min-width:220px}
.dy-hero h1{margin:0;font-size:19px;font-weight:650;color:var(--dy-text)}
.dy-sub{color:var(--dy-sub);font-size:12.5px;margin-top:2px}
.dy-pills{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.dy-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;font-size:12px;background:var(--dy-card-2);border:1px solid var(--dy-line);color:var(--dy-sub)}
.dy-pill.ok{color:var(--dy-ok);border-color:rgba(26,127,55,.35)}
.dy-pill.warn{color:var(--dy-warn);border-color:rgba(191,135,0,.35)}
.dy-pill.err{color:var(--dy-err);border-color:rgba(207,34,46,.35)}
.dy-dot{width:7px;height:7px;border-radius:50%;background:var(--dy-dim)}
.dy-dot.ok{background:var(--dy-ok)}.dy-dot.warn{background:var(--dy-warn)}.dy-dot.err{background:var(--dy-err)}
.dy-hero-side{display:flex;flex-direction:column;gap:8px;align-items:flex-end}
.dy-seg{display:inline-flex;border:1px solid var(--dy-line-2);border-radius:9px;overflow:hidden;background:var(--dy-card)}
.dy-seg button{border:0;background:transparent;padding:5px 11px;font:inherit;font-size:12.5px;color:var(--dy-sub);cursor:pointer;border-left:1px solid var(--dy-line)}
.dy-seg button:first-child{border-left:0}
.dy-seg button.on{background:var(--dy-tint-2);color:var(--dy-accent-2);font-weight:600}
.dy-tabs{display:flex;gap:3px;margin:16px 0;padding:4px;border-radius:12px;background:var(--dy-card-2);border:1px solid var(--dy-line);overflow-x:auto;position:sticky;top:0;z-index:5}
.dy-tab{flex:none;border:0;background:transparent;color:var(--dy-sub);padding:6px 12px;border-radius:8px;font-size:13px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:6px}
.dy-tab:hover{background:var(--dy-hover);color:var(--dy-text)}
.dy-tab.on{background:var(--dy-card);color:var(--dy-accent-2);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08),0 0 0 1px var(--dy-line)}
.dy-count{font-size:11px;padding:0 6px;border-radius:999px;background:var(--dy-tint-2);color:var(--dy-accent-2);font-weight:600}
.dy-grid{display:grid;gap:12px}
.dy-g4{grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}
.dy-g2{grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
.dy-card{background:var(--dy-card);border:1px solid var(--dy-line);border-radius:14px;padding:15px 17px;min-width:0;overflow:hidden}
.dy-card h3{margin:0 0 8px;font-size:14px;font-weight:620;display:flex;align-items:center;gap:8px;justify-content:space-between;flex-wrap:wrap}
.dy-subtabs{display:inline-flex;gap:4px;padding:3px;border-radius:10px;background:var(--dy-card-2);border:1px solid var(--dy-line);flex-wrap:wrap;max-width:100%}
.dy-subtab{border:0;background:transparent;color:var(--dy-sub);padding:5px 11px;border-radius:7px;font:inherit;font-size:12.5px;cursor:pointer;white-space:nowrap}
.dy-subtab:hover{background:var(--dy-hover);color:var(--dy-text)}
.dy-subtab.on{background:var(--dy-card);color:var(--dy-accent-2);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08),0 0 0 1px var(--dy-line)}
.dy-table-wrap{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}
.dy-sticker-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px}
.dy-sticker-card{border:1px solid var(--dy-line);border-radius:12px;padding:10px;background:var(--dy-card-2);display:flex;flex-direction:column;gap:6px;min-width:0}
.dy-sticker-img{width:100%;height:112px;object-fit:contain;border-radius:8px;background:var(--dy-card);border:1px solid var(--dy-line)}
.dy-modal-mask{position:fixed;inset:0;padding:16px;background:rgba(0,0,0,.46);display:flex;align-items:center;justify-content:center;z-index:120;overflow:auto;box-sizing:border-box}
.dy-modal{width:100%;max-width:min(460px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;background:var(--dy-card);border:1px solid var(--dy-line-2);border-radius:14px;padding:18px 20px;box-shadow:0 16px 40px rgba(0,0,0,.28);box-sizing:border-box}
.dy-modal h4{margin:0 0 8px;font-size:15px;font-weight:650;color:var(--dy-text)}
.dy-modal p{margin:0 0 12px;color:var(--dy-sub);font-size:13px;word-break:break-word;overflow-wrap:anywhere}
.dy-modal-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap}
.dy-stat .n{font-size:24px;font-weight:650;color:var(--dy-accent-2);font-variant-numeric:tabular-nums;margin-top:2px}
.dy-stat .l{color:var(--dy-sub);font-size:12px}
.dy-row{display:flex;align-items:flex-start;gap:14px;padding:10px 0;border-top:1px solid var(--dy-line)}
.dy-row:first-of-type{border-top:0}
.dy-label{flex:0 0 185px;padding-top:4px}
.dy-label b{display:block;font-weight:560}
.dy-label small{display:block;color:var(--dy-dim);font-size:11.5px;margin-top:2px}
.dy-ctl{flex:1;min-width:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dy-flex{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dy-input,.dy-select,.dy-textarea{border:1px solid var(--dy-line-2);border-radius:8px;padding:6px 10px;background:var(--dy-card);color:var(--dy-text);font:inherit;outline:none;box-sizing:border-box}
.dy-input:focus,.dy-select:focus,.dy-textarea:focus{border-color:var(--dy-accent);box-shadow:0 0 0 3px var(--dy-tint-2)}
.dy-input{width:230px;max-width:100%}.dy-input.sm{width:96px}.dy-input.wide{width:100%}
.dy-textarea{width:100%;min-height:84px;resize:vertical;font-family:var(--dsh-font-family-code,ui-monospace,monospace);font-size:12.5px}
.dy-btn{border:1px solid var(--dy-line-2);background:var(--dy-card);color:var(--dy-text);padding:5px 12px;border-radius:8px;font:inherit;font-size:12.5px;cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;text-decoration:none}
.dy-btn:hover{background:var(--dy-hover)}
.dy-btn:disabled{opacity:.5;cursor:default}
.dy-btn.primary{background:var(--dy-accent);border-color:var(--dy-accent);color:#fff}
.dy-btn.danger{color:var(--dy-err);border-color:rgba(207,34,46,.35)}
.dy-btn.danger.solid{background:var(--dy-err);border-color:var(--dy-err);color:#fff}
.dy-btn.sm{padding:3px 9px;font-size:12px}
.dy-switch{position:relative;width:38px;height:22px;border-radius:999px;background:var(--dy-line-2);border:0;cursor:pointer;flex:none;transition:background .15s}
.dy-switch:after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.22);transition:left .15s}
.dy-switch.on{background:var(--dy-accent)}.dy-switch.on:after{left:19px}
.dy-table{width:100%;border-collapse:collapse;font-size:12.5px}
.dy-table th,.dy-table td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--dy-line);vertical-align:top}
.dy-table th{color:var(--dy-sub);font-weight:560}
.dy-code{font-family:var(--dsh-font-family-code,ui-monospace,monospace);font-size:12px;background:var(--dy-card-2);padding:1px 5px;border-radius:4px;border:1px solid var(--dy-line);overflow-wrap:anywhere;word-break:break-word;max-width:100%}
.dy-note{padding:10px 12px;border-radius:10px;background:var(--dy-tint);border:1px solid var(--dy-tint-2);font-size:12.5px;word-break:break-word;overflow-wrap:anywhere}
.dy-note.err{background:rgba(207,34,46,.08);border-color:rgba(207,34,46,.28);color:var(--dy-err)}
.dy-note.warn{background:rgba(191,135,0,.08);border-color:rgba(191,135,0,.28)}
.dy-savebar{position:sticky;bottom:14px;margin-top:16px;padding:10px 16px;border-radius:12px;background:var(--dy-card);
  border:1px solid var(--dy-accent);box-shadow:0 8px 24px rgba(0,0,0,.16);display:flex;align-items:center;gap:10px;flex-wrap:wrap;z-index:10;box-sizing:border-box}
.dy-savebar .msg{flex:1;min-width:140px;font-weight:560}
.dy-toast{position:fixed;right:16px;bottom:16px;max-width:min(440px,calc(100vw - 32px));padding:9px 14px;border-radius:10px;background:var(--dy-text);color:var(--dy-bg);font-size:12.5px;z-index:130;box-shadow:0 6px 20px rgba(0,0,0,.22);word-break:break-word;overflow-wrap:anywhere;white-space:pre-wrap;box-sizing:border-box}
.dy-toast.err{background:var(--dy-err);color:#fff}
.dy-toast.ok{background:var(--dy-ok);color:#fff}
@media (max-width:680px){.dy-row{flex-direction:column;gap:6px}.dy-label{flex:none}.dy-wrap{padding:0 12px}.dy-hero-side{align-items:flex-start}}
`
    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById('dy-panel-style')) return
      const s = document.createElement('style')
      s.id = 'dy-panel-style'
      s.textContent = CSS
      document.head.appendChild(s)
    }

    // ---------------- 基础组件 ----------------
    function DouyinIcon(props) {
      const size = (props && props.size) || 18
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M14 4v10.5a4 4 0 1 1-3-3.87' }),
        h('path', { d: 'M14 4c.9 2.3 2.7 3.7 5 4' }),
      )
    }

    function Switch({ on, onChange, disabled, title }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': Boolean(on),
        disabled: Boolean(disabled),
        title,
        className: cx('dy-switch', on && 'on'),
        onClick: () => !disabled && onChange && onChange(!on),
      })
    }

    function Row({ title, desc, children }) {
      return h(
        'div',
        { className: 'dy-row' },
        h('div', { className: 'dy-label' }, h('b', null, title), desc ? h('small', null, desc) : null),
        h('div', { className: 'dy-ctl' }, children),
      )
    }

    function SubTabs({ items, active, onChange }) {
      return h(
        'div',
        { className: 'dy-subtabs', role: 'tablist' },
        items.map((it) =>
          h(
            'button',
            {
              key: it.id,
              type: 'button',
              role: 'tab',
              'aria-selected': active === it.id,
              className: cx('dy-subtab', active === it.id && 'on'),
              onClick: () => onChange(it.id),
            },
            it.label,
            typeof it.count === 'number' && it.count > 0 ? h('span', { className: 'dy-count', style: { marginLeft: 5 } }, it.count) : null,
          ),
        ),
      )
    }

    function DialogModal({ dialog, onClose }) {
      const [val, setVal] = useState('')
      useEffect(() => {
        if (dialog && dialog.kind === 'prompt') setVal(dialog.defaultValue || '')
      }, [dialog])
      useEffect(() => {
        if (!dialog) return
        const onKey = (e) => {
          if (e.key === 'Escape') onClose(dialog.kind === 'prompt' ? null : false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [dialog, onClose])
      if (!dialog) return null
      const submit = () => onClose(dialog.kind === 'prompt' ? val : true)
      return h(
        'div',
        {
          className: 'dy-modal-mask',
          role: 'dialog',
          'aria-modal': 'true',
          onClick: (e) => {
            if (e.target === e.currentTarget) onClose(dialog.kind === 'prompt' ? null : false)
          },
        },
        h(
          'div',
          { className: 'dy-modal' },
          h('h4', null, dialog.title || '请确认'),
          dialog.message ? h('p', null, dialog.message) : null,
          dialog.kind === 'prompt'
            ? h('input', {
                className: 'dy-input wide',
                autoFocus: true,
                value: val,
                placeholder: dialog.placeholder || '',
                onChange: (e) => setVal(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter') submit() },
              })
            : null,
          h(
            'div',
            { className: 'dy-modal-foot' },
            h('button', { type: 'button', className: 'dy-btn', onClick: () => onClose(dialog.kind === 'prompt' ? null : false) }, '取消'),
            h('button', { type: 'button', className: cx('dy-btn', dialog.danger ? 'danger solid' : 'primary'), onClick: submit }, dialog.confirmLabel || '确认'),
          ),
        ),
      )
    }

    const stickerImgUrl = (md5) => {
      const tok = getSavedToken()
      return API + '/stickers/file?md5=' + encodeURIComponent(md5) + (tok ? '&token=' + encodeURIComponent(tok) : '')
    }

    const MODE_META = {
      observe: { label: '观察', cls: '', desc: '只记录与审计，绝不生成回复或发送' },
      draft: { label: '草稿', cls: 'warn', desc: '仅生成待审草稿，不自动发送' },
      approval: { label: '审批', cls: 'warn', desc: '生成草稿，人工批准后才真实发送' },
      auto: { label: '自动', cls: 'ok', desc: '命中规则后自动生成并发送（仍受频控与急停保护）' },
      disabled: { label: '停用', cls: 'err', desc: '全部停止' },
    }

    const MODE_OPTIONS = [
      ['inherit', '跟随全局模式'],
      ['observe', '观察（仅记录）'],
      ['draft', '草稿（仅生成草稿）'],
      ['approval', '审批（人工批准发送）'],
      ['auto', '自动（命中直接回复）'],
      ['disabled', '停用'],
    ]

    const SCOPE_OPTIONS = [
      ['ids', '仅指定作品 ID'],
      ['latest', '自动监控最新 N 条'],
      ['window', '自动监控最近 N 天'],
      ['all', '监控主号全部作品'],
    ]

    const TRIGGER_LABELS = {
      question_only: '仅提问类评论',
      all: '全部新评论',
      mention_only: '仅被 @ 提及',
    }

    const EVENT_TYPE_LABELS = {
      'dm.received': '私信消息',
      'group.mention': '群聊被 @',
      'group.received': '群聊消息',
      'comment.created': '作品新评论',
      'comment.replied': '评论被回复',
      'owner.mention': '主号被 @',
      'owner.comment.replied': '主号评论被回',
      'avatar.mention': '小号被 @',
    }

    const ROLE_LABELS = { owner: '主号', avatar: '小号', member: '成员', admin: '管理员' }
    const STATUS_LABELS = { recorded: '已记录', ignored: '已忽略', handled: '已处理', pending: '待审核', approved: '已批准', rejected: '已拒绝', sent: '已发送', failed: '发送失败', uncertain: '待确认' }
    const CONFIDENCE_LABELS = { high: '高', medium: '中', low: '低' }
    const STAGE_LABELS = { normalize: '感知', trigger: '规则判断', route: '入队', reply: '生成回复', send: '发送' }
    const labelOf = (map, k) => (k && map[k]) || k || '—'

    function ModeSelect({ value, onChange, ariaLabel }) {
      return h(
        'select',
        { className: 'dy-select', value: value || 'inherit', 'aria-label': ariaLabel, onChange: (e) => onChange(e.target.value) },
        MODE_OPTIONS.map(([k, lbl]) => h('option', { key: k, value: k }, lbl)),
      )
    }

    const TABS = [
      { id: 'overview', label: '总览' },
      { id: 'accounts', label: '连接与账号' },
      { id: 'drafts', label: '待审核草稿' },
      { id: 'automation', label: '自动化设置' },
      { id: 'sessions', label: '会话与互动' },
      { id: 'persona', label: '人格与资产' },
      { id: 'system', label: '系统诊断' },
    ]
    const LEGACY_TAB_MAP = { inbox: 'sessions', spaces: 'sessions', contacts: 'persona' }

    // ---------------- 各页签 ----------------
    function OverviewTab({ dash, sys, recent, onDraftEvent, onRefresh }) {
      const cards = [
        ['24h 入站事件', dash.events24h],
        ['24h 已忽略', dash.ignored24h],
        ['待处理任务', dash.tasksQueued],
        ['24h 发送 / 失败', String(dash.sends24h) + ' / ' + String(dash.failedSends24h)],
      ]
      return h(
        'div',
        { className: 'dy-grid' },
        h(
          'div',
          { className: 'dy-grid dy-g4' },
          cards.map(([k, v]) =>
            h('div', { key: k, className: 'dy-card dy-stat' }, h('div', { className: 'l' }, k), h('div', { className: 'n' }, v)),
          ),
        ),
        sys
          ? h(
              'div',
              { className: 'dy-card' },
              h('h3', null, '双账号与通道状态', h('button', { type: 'button', className: 'dy-btn sm', onClick: onRefresh }, '刷新')),
              h(
                'div',
                { className: 'dy-flex' },
                h('span', { className: 'dy-pill' }, '大号（只读） ', h('code', { className: 'dy-code' }, sys.accounts.owner.uid || '未配置')),
                h('span', { className: 'dy-pill ok' }, '小号（读写） ', h('code', { className: 'dy-code' }, sys.accounts.avatar.uid || '未配置')),
                h('span', { className: 'dy-pill' }, '部署 ', sys.channel.deployMode),
                h('span', { className: cx('dy-pill', sys.channel.unofficialApi && sys.channel.unofficialApi.enabled ? 'err' : 'ok') },
                  '非公开接口：', sys.channel.unofficialApi && sys.channel.unofficialApi.enabled ? '开启' : '关闭'),
                h('span', { className: cx('dy-pill', sys.adminProtected ? 'ok' : 'warn') },
                  sys.adminProtected ? '管理接口受保护（DSH 登录态 + 令牌）' : '仅 DSH 登录态保护'),
              ),
            )
          : null,
        h(
          'div',
          { className: 'dy-card' },
          h('h3', null, '最近入站事件', h('span', { className: 'dy-sub' }, '最近 10 条')),
          h(
            'div',
            { className: 'dy-table-wrap' },
            h(
              'table',
              { className: 'dy-table' },
              h('thead', null, h('tr', null, h('th', null, '时间'), h('th', null, '类型'), h('th', null, '接收方'), h('th', null, '状态'), h('th', null, '最近审计'), h('th', null, '操作'))),
              h(
                'tbody',
                null,
                recent.length
                  ? recent.map((e) => {
                      const last = (e.audit && e.audit[e.audit.length - 1]) || {}
                      return h(
                        'tr',
                        { key: e.id },
                        h('td', null, fmtTime(e.at)),
                        h('td', null, h('span', { className: 'dy-pill' }, labelOf(EVENT_TYPE_LABELS, e.type))),
                        h('td', null, labelOf(ROLE_LABELS, e.received_by)),
                        h('td', null, labelOf(STATUS_LABELS, e.status)),
                        h('td', null, h('code', { className: 'dy-code' }, last.reason || last.decision || '—')),
                        h(
                          'td',
                          null,
                          e.status === 'recorded' && dash.mode === 'draft'
                            ? h('button', { type: 'button', className: 'dy-btn sm', onClick: () => onDraftEvent(e.id) }, '生成草稿')
                            : '—',
                        ),
                      )
                    })
                  : h('tr', null, h('td', { colSpan: 6, className: 'dy-sub' }, '暂无入站事件')),
              ),
            ),
          ),
        ),
      )
    }

    function DraftsTab({ toast, onChanged, askConfirm }) {
      const [status, setStatus] = useState('pending')
      const [items, setItems] = useState([])
      const [edits, setEdits] = useState({})
      const [busyId, setBusyId] = useState('')
      const [err, setErr] = useState('')

      const load = useCallback(async () => {
        try {
          setErr('')
          const r = await api('/drafts?status=' + encodeURIComponent(status))
          const list = (r && r.items) || []
          setItems(list)
          const map = {}
          for (const x of list) map[x.id] = x.content || ''
          setEdits(map)
        } catch (e) {
          setErr(e.message)
        }
      }, [status])

      useEffect(() => { load() }, [load])

      const act = async (id, action) => {
        if (action === 'approve') {
          const ok = await askConfirm({ title: '批准发送草稿', message: '确认批准并真实发送这条回复到抖音？', confirmLabel: '确认发送' })
          if (!ok) return
        }
        setBusyId(id)
        try {
          const payload = action === 'edit' ? { id, action: 'edit', content: edits[id] || '' } : { id, action }
          const r = await api('/drafts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
          toast(
            action === 'edit'
              ? '草稿已保存'
              : action === 'reject'
                ? '草稿已拒绝'
                : r && r.sent
                  ? '已发送（' + (r.reason || 'confirmed') + '）'
                  : '批准完成：' + ((r && (r.reason || r.status)) || '请检查状态'),
            action === 'approve' && r && !r.sent ? 'err' : 'ok',
          )
          await load()
          onChanged && onChanged()
        } catch (e) {
          toast('操作失败：' + e.message, 'err')
        } finally {
          setBusyId('')
        }
      }

      return h(
        'div',
        { className: 'dy-grid' },
        h(
          'div',
          { className: 'dy-flex' },
          h(
            'select',
            { className: 'dy-select', value: status, onChange: (e) => setStatus(e.target.value) },
            h('option', { value: 'pending' }, '待审核'),
            h('option', { value: 'approved' }, '已批准'),
            h('option', { value: 'rejected' }, '已拒绝'),
          ),
          h('button', { type: 'button', className: 'dy-btn', onClick: load }, '刷新'),
        ),
        err ? h('div', { className: 'dy-note err' }, err) : null,
        items.length
          ? items.map((x) => {
              let target = {}
              try { target = JSON.parse(x.target_json || '{}') } catch {}
              const targetDesc = target.conversationId || target.groupId || (target.workId ? target.workId + '/' + (target.commentId || '') : '')
              const isBusy = busyId === x.id
              return h(
                'div',
                { key: x.id, className: 'dy-card' },
                h(
                  'div',
                  { className: 'dy-flex', style: { marginBottom: 8 } },
                  h('span', { className: 'dy-pill' }, '目标 ', h('code', { className: 'dy-code' }, target.kind || '?'), ' ', targetDesc),
                  h('span', { className: 'dy-sub' }, fmtTime(x.created_at), x.edited ? ' · 已人工编辑' : ''),
                ),
                h('textarea', {
                  className: 'dy-textarea',
                  rows: 3,
                  value: edits[x.id] ?? x.content ?? '',
                  disabled: status !== 'pending' || isBusy,
                  onChange: (e) => setEdits((m) => Object.assign({}, m, { [x.id]: e.target.value })),
                }),
                status === 'pending'
                  ? h(
                      'div',
                      { className: 'dy-flex', style: { marginTop: 10 } },
                      h('button', { type: 'button', className: 'dy-btn', disabled: isBusy, onClick: () => act(x.id, 'edit') }, '保存编辑'),
                      h('button', { type: 'button', className: 'dy-btn primary', disabled: isBusy, onClick: () => act(x.id, 'approve') }, isBusy ? '发送中…' : '批准并发送'),
                      h('button', { type: 'button', className: 'dy-btn danger', disabled: isBusy, onClick: () => act(x.id, 'reject') }, '拒绝'),
                    )
                  : null,
              )
            })
          : h('div', { className: 'dy-card dy-sub' }, '当前状态下没有草稿'),
      )
    }

    function AutomationTab({ draftCfg, setDraftCfg, toast }) {
      const [showJson, setShowJson] = useState(false)
      const [jsonText, setJsonText] = useState('')
      const [jsonErr, setJsonErr] = useState('')
      const [triggerScope, setTriggerScope] = useState('ownerWorks')

      useEffect(() => {
        if (showJson && draftCfg) setJsonText(JSON.stringify(draftCfg, null, 2))
      }, [showJson, draftCfg])

      if (!draftCfg) return h('div', { className: 'dy-card dy-sub' }, '配置加载中…')
      const set = (p, v) => setDraftCfg((cur) => setPath(cur, p, v))

      const effectiveListMode = (feat) => {
        const m = feat && feat.listMode
        if (m && m !== 'auto') return m
        if (feat && Array.isArray(feat.whitelist) && feat.whitelist.length > 0) return 'whitelist'
        if (feat && Array.isArray(feat.blacklist) && feat.blacklist.length > 0) return 'blacklist'
        return 'all'
      }

      const pm = getPath(draftCfg, 'features.privateMessage') || {}
      const grp = getPath(draftCfg, 'features.group') || {}
      const pmListMode = effectiveListMode(pm)
      const grpListMode = effectiveListMode(grp)
      const matrix = getPath(draftCfg, 'features.triggers.' + triggerScope) || {}
      const setRule = (cond, key, val) => set('features.triggers.' + triggerScope + '.' + cond + '.' + key, val)
      const setAllRulesInherit = () => {
        setDraftCfg((cur) => {
          let next = clone(cur)
          const base = 'features.triggers.' + triggerScope + '.'
          for (const cond of ['anyoneMentionsOwner', 'ownerMentionsAvatar', 'anyoneMentionsAvatar', 'newComment', 'questionComment', 'replyToOwnerComment', 'replyToAvatarComment']) {
            next = setPath(next, base + cond + '.mode', 'inherit')
            next = setPath(next, base + cond + '.approvalRequired', false)
          }
          if (triggerScope === 'ownerWorks') next = setPath(next, 'features.creatorWatch.mode', 'inherit')
          return next
        })
        toast('已将当前范围所有评论规则设为「跟随全局模式」，点击底部「保存设置」生效', 'ok')
      }
      const isDirectAll = Boolean(matrix.newComment && matrix.newComment.enabled)
      const isDirectQuestion = !isDirectAll && Boolean(matrix.questionComment && matrix.questionComment.enabled)
      const isMentionOnly = !isDirectAll && !isDirectQuestion

      const applyCommentPreset = (preset) => {
        setDraftCfg((cur) => {
          let next = clone(cur)
          const base = 'features.triggers.' + triggerScope + '.'
          if (preset === 'mention_only') {
            next = setPath(next, base + 'newComment.enabled', false)
            next = setPath(next, base + 'questionComment.enabled', false)
            const anyMentionOn =
              Boolean(getPath(next, base + 'ownerMentionsAvatar.enabled')) ||
              Boolean(getPath(next, base + 'anyoneMentionsAvatar.enabled')) ||
              Boolean(getPath(next, base + 'anyoneMentionsOwner.enabled'))
            if (!anyMentionOn) next = setPath(next, base + 'ownerMentionsAvatar.enabled', true)
          } else if (preset === 'question') {
            next = setPath(next, base + 'newComment.enabled', false)
            next = setPath(next, base + 'questionComment.enabled', true)
          } else if (preset === 'all_new') {
            next = setPath(next, base + 'newComment.enabled', true)
          }
          return next
        })
      }

      const listModeLabels = [
        ['all', '全部允许'],
        ['whitelist', '仅白名单可用'],
        ['blacklist', '仅黑名单不可用'],
      ]

      return h(
        'div',
        { className: 'dy-grid' },
        h(
          'div',
          { className: 'dy-card' },
          h('h3', null, '全局运行与频控'),
          h(Row, { title: '启用总开关', desc: '关闭后所有感知与发送全部暂停' },
            h(Switch, { on: Boolean(getPath(draftCfg, 'runtime.enabled')), onChange: (v) => set('runtime.enabled', v) })),
          h(Row, { title: '每日最大发送数', desc: '仅统计已发/不确定发送（不计失败）；填 0 表示不限总量，不再做硬上限截断' },
            h('input', { className: 'dy-input sm', type: 'number', min: 0, value: getPath(draftCfg, 'runtime.limits.maxSendsPerDay') ?? 100, onChange: (e) => set('runtime.limits.maxSendsPerDay', Number(e.target.value || 0)) }),
            h('span', { className: 'dy-sub' }, '条/日（0=不限） · 最小间隔'),
            h('input', { className: 'dy-input sm', type: 'number', min: 0, value: getPath(draftCfg, 'runtime.limits.minIntervalMs') ?? 5000, onChange: (e) => set('runtime.limits.minIntervalMs', Number(e.target.value || 0)) }),
            h('span', { className: 'dy-sub' }, 'ms（0=不限）'),
          ),
          h(Row, { title: '明确失败自动重试', desc: '仅重试可恢复 failed，绝不重发 uncertain 或验证拦截' },
            h('input', { className: 'dy-input sm', type: 'number', value: getPath(draftCfg, 'runtime.limits.maxTaskRetries') ?? 3, onChange: (e) => set('runtime.limits.maxTaskRetries', Number(e.target.value || 0)) }),
            h('span', { className: 'dy-sub' }, '次（0 = 关闭）'),
          ),
        ),
        h(
          'div',
          { className: 'dy-grid dy-g2' },
          h(
            'div',
            { className: 'dy-card' },
            h('h3', null, '私信设置（小号）'),
            h(Row, { title: '开启私信监听' }, h(Switch, { on: Boolean(pm.enabled), onChange: (v) => set('features.privateMessage.enabled', v) })),
            h(Row, { title: '私信执行模式' },
              h(ModeSelect, { value: pm.mode, ariaLabel: '私信执行模式', onChange: (v) => set('features.privateMessage.mode', v) })),
            h(Row, { title: '允许回复对象', desc: '小号互关好友与信任名单默认放行；关闭陌生人后将拦截所有非互关陌生人私信' },
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(pm.allowOwner), onChange: (v) => set('features.privateMessage.allowOwner', v) }), '主人'),
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(pm.allowStrangers), onChange: (v) => set('features.privateMessage.allowStrangers', v) }), '陌生人'),
            ),
            h(Row, { title: '私信名单模式', desc: '切换模式不会清空已填名单' },
              h(
                'div',
                { className: 'dy-seg', role: 'group', 'aria-label': '私信名单模式' },
                listModeLabels.map(([k, lbl]) =>
                  h('button', { key: k, type: 'button', className: cx(pmListMode === k && 'on'), onClick: () => set('features.privateMessage.listMode', k) }, lbl),
                ),
              ),
            ),
            h(Row, { title: '私信白名单 UID', desc: '逗号或空格分隔（仅白名单模式生效）' },
              h('input', { className: 'dy-input wide', value: joinList(pm.whitelist), placeholder: '例如 82166024912', onChange: (e) => set('features.privateMessage.whitelist', splitList(e.target.value)) })),
            h(Row, { title: '私信黑名单 UID', desc: '仅黑名单模式拦截这些用户' },
              h('input', { className: 'dy-input wide', value: joinList(pm.blacklist), onChange: (e) => set('features.privateMessage.blacklist', splitList(e.target.value)) })),
            h(Row, { title: '单人每小时上限' },
              h('input', { className: 'dy-input sm', type: 'number', value: pm.maxRepliesPerContactPerHour ?? 6, onChange: (e) => set('features.privateMessage.maxRepliesPerContactPerHour', Number(e.target.value || 0)) })),
          ),
          h(
            'div',
            { className: 'dy-card' },
            h('h3', null, '群聊设置（小号）'),
            h(Row, { title: '开启群聊监听' }, h(Switch, { on: Boolean(grp.enabled), onChange: (v) => set('features.group.enabled', v) })),
            h(Row, { title: '群聊触发方式', desc: '在“仅被 @ 才回”和“无需 @ 全部回”间切换' },
              h(
                'div',
                { className: 'dy-seg', role: 'group', 'aria-label': '群聊触发方式' },
                h('button', { type: 'button', className: cx(grp.mentionOnly !== false && 'on'), onClick: () => set('features.group.mentionOnly', true) }, '仅被 @ 时回复'),
                h('button', { type: 'button', className: cx(grp.mentionOnly === false && 'on'), onClick: () => set('features.group.mentionOnly', false) }, '无需 @ 全部回复'),
              ),
            ),
            h(Row, { title: '群聊执行模式' },
              h(ModeSelect, { value: grp.mode, ariaLabel: '群聊执行模式', onChange: (v) => set('features.group.mode', v) })),
            h(Row, { title: '群聊名单模式', desc: '切换模式不会清空已填名单' },
              h(
                'div',
                { className: 'dy-seg', role: 'group', 'aria-label': '群聊名单模式' },
                listModeLabels.map(([k, lbl]) =>
                  h('button', { key: k, type: 'button', className: cx(grpListMode === k && 'on'), onClick: () => set('features.group.listMode', k) }, lbl),
                ),
              ),
            ),
            h(Row, { title: '群白名单 ID', desc: '逗号或空格分隔（仅白名单模式生效）' },
              h('input', { className: 'dy-input wide', value: joinList(grp.whitelist), placeholder: '例如 7717004447167070757', onChange: (e) => set('features.group.whitelist', splitList(e.target.value)) })),
            h(Row, { title: '群黑名单 ID', desc: '仅黑名单模式拦截这些群' },
              h('input', { className: 'dy-input wide', value: joinList(grp.blacklist), onChange: (e) => set('features.group.blacklist', splitList(e.target.value)) })),
          ),
        ),
        h(
          'div',
          { className: 'dy-card' },
          h(
            'h3',
            null,
            '评论触发策略（可视化开关）',
            h(
              'div',
              { className: 'dy-flex' },
              h('button', { type: 'button', className: 'dy-btn sm', onClick: setAllRulesInherit }, '一键全部跟随全局模式'),
              h(
                'div',
                { className: 'dy-seg', role: 'group', 'aria-label': '评论规则范围' },
                h('button', { type: 'button', className: cx(triggerScope === 'ownerWorks' && 'on'), onClick: () => setTriggerScope('ownerWorks') }, '主账号作品'),
                h('button', { type: 'button', className: cx(triggerScope === 'otherWorks' && 'on'), onClick: () => setTriggerScope('otherWorks') }, '他人作品'),
              ),
            ),
          ),
          h(Row, {
            title: triggerScope === 'ownerWorks' ? '启用「主账号作品」评论触发' : '启用「他人作品」评论触发',
            desc: triggerScope === 'otherWorks' ? '开启后在他人作品下按下方规则触发；主账号作品下完整支持' : '关闭后该范围下的所有评论规则均不触发',
          }, h(Switch, { on: Boolean(getPath(draftCfg, 'features.triggers.scopes.' + triggerScope)), onChange: (v) => set('features.triggers.scopes.' + triggerScope, v) })),
          h(Row, {
            title: '允许陌生人触发评论回复',
            desc: '关闭后仅响应主人、信任名单及小号互关好友的评论/@/追评，拦截所有非互关陌生人',
          }, h(Switch, { on: getPath(draftCfg, 'features.triggers.allowStrangers') !== false, onChange: (v) => set('features.triggers.allowStrangers', v) })),
          h(Row, {
            title: '允许互关好友评论区委托私信发图/截帧',
            desc: '仅限主人、信任名单及小号互关好友；收件人硬锁定当事人本人且仅限当前作品图集/视频帧',
          }, h(Switch, { on: getPath(draftCfg, 'features.triggers.allowFriendWorkMediaDm') !== false, onChange: (v) => set('features.triggers.allowFriendWorkMediaDm', v) })),
          h(Row, { title: '回复方式快捷切换', desc: '一键在“仅被 @ 才回”和“直接回复别人评论”之间切换' },
            h(
              'div',
              { className: 'dy-seg', role: 'group', 'aria-label': '评论回复方式' },
              h('button', { type: 'button', className: cx(isMentionOnly && 'on'), onClick: () => applyCommentPreset('mention_only') }, '仅被 @ 时回复'),
              h('button', { type: 'button', className: cx(isDirectQuestion && 'on'), onClick: () => applyCommentPreset('question') }, '直接回复提问评论'),
              h('button', { type: 'button', className: cx(isDirectAll && 'on'), onClick: () => applyCommentPreset('all_new') }, '直接回复全部新评论'),
            ),
          ),
          h(
            'div',
            { className: 'dy-grid dy-g2' },
            h(
              'div',
              null,
              h(Row, { title: '有人 @ 主账号时，小号主动代回', desc: '别人 @ 大号时由小号直接代为回复' },
                h(Switch, { on: Boolean(matrix.anyoneMentionsOwner && matrix.anyoneMentionsOwner.enabled), onChange: (v) => setRule('anyoneMentionsOwner', 'enabled', v) }),
                h(ModeSelect, { value: matrix.anyoneMentionsOwner && matrix.anyoneMentionsOwner.mode, ariaLabel: '有人@主账号模式', onChange: (v) => setRule('anyoneMentionsOwner', 'mode', v) })),
              h(Row, { title: '主账号 @ 小号时触发回复', desc: '大号主动 @ 小号召唤回复' },
                h(Switch, { on: Boolean(matrix.ownerMentionsAvatar && matrix.ownerMentionsAvatar.enabled), onChange: (v) => setRule('ownerMentionsAvatar', 'enabled', v) }),
                h(ModeSelect, { value: matrix.ownerMentionsAvatar && matrix.ownerMentionsAvatar.mode, ariaLabel: '主账号@小号模式', onChange: (v) => setRule('ownerMentionsAvatar', 'mode', v) })),
              h(Row, { title: '网友 @ 小号时触发回复', desc: '任何人 @ 小号时触发回复' },
                h(Switch, { on: Boolean(matrix.anyoneMentionsAvatar && matrix.anyoneMentionsAvatar.enabled), onChange: (v) => setRule('anyoneMentionsAvatar', 'enabled', v) }),
                h(ModeSelect, { value: matrix.anyoneMentionsAvatar && matrix.anyoneMentionsAvatar.mode, ariaLabel: '网友@小号模式', onChange: (v) => setRule('anyoneMentionsAvatar', 'mode', v) })),
            ),
            h(
              'div',
              null,
              h(Row, { title: '直接回复全部新评论', desc: '无需 @，直接回复作品下新评论' },
                h(Switch, { on: Boolean(matrix.newComment && matrix.newComment.enabled), onChange: (v) => setRule('newComment', 'enabled', v) }),
                h(ModeSelect, { value: matrix.newComment && matrix.newComment.mode, ariaLabel: '全部新评论模式', onChange: (v) => setRule('newComment', 'mode', v) })),
              h(Row, { title: '直接回复提问类评论', desc: '无需 @，仅回复疑问或提问类评论' },
                h(Switch, { on: Boolean(matrix.questionComment && matrix.questionComment.enabled), onChange: (v) => setRule('questionComment', 'enabled', v) }),
                h(ModeSelect, { value: matrix.questionComment && matrix.questionComment.mode, ariaLabel: '提问类评论模式', onChange: (v) => setRule('questionComment', 'mode', v) })),
              h(Row, { title: '回复大号评论时触发', desc: '有人回复主账号发的评论' },
                h(Switch, { on: Boolean(matrix.replyToOwnerComment && matrix.replyToOwnerComment.enabled), onChange: (v) => setRule('replyToOwnerComment', 'enabled', v) }),
                h(ModeSelect, { value: matrix.replyToOwnerComment && matrix.replyToOwnerComment.mode, ariaLabel: '回复大号评论模式', onChange: (v) => setRule('replyToOwnerComment', 'mode', v) })),
              h(Row, { title: '回复小号评论时触发', desc: '有人回复机器人发的评论' },
                h(Switch, { on: Boolean(matrix.replyToAvatarComment && matrix.replyToAvatarComment.enabled), onChange: (v) => setRule('replyToAvatarComment', 'enabled', v) }),
                h(ModeSelect, { value: matrix.replyToAvatarComment && matrix.replyToAvatarComment.mode, ariaLabel: '回复小号评论模式', onChange: (v) => setRule('replyToAvatarComment', 'mode', v) })),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dy-grid dy-g2' },
          h(
            'div',
            { className: 'dy-card' },
            h('h3', null, '主人作品监控与主号屏蔽'),
            h(Row, { title: '开启作品评论监听' }, h(Switch, { on: Boolean(getPath(draftCfg, 'features.creatorWatch.enabled')), onChange: (v) => set('features.creatorWatch.enabled', v) })),
            h(Row, { title: '作品监控模式' },
              h(ModeSelect, { value: getPath(draftCfg, 'features.creatorWatch.mode'), ariaLabel: '作品监控模式', onChange: (v) => set('features.creatorWatch.mode', v) })),
            h(Row, { title: '作品发现范围' },
              h('select', { className: 'dy-select', value: getPath(draftCfg, 'features.creatorWatch.scope') || 'ids', onChange: (e) => set('features.creatorWatch.scope', e.target.value) },
                SCOPE_OPTIONS.map(([k, lbl]) => h('option', { key: k, value: k }, lbl))),
              h('span', { className: 'dy-sub' }, '最新条数'),
              h('input', { className: 'dy-input sm', type: 'number', value: getPath(draftCfg, 'features.creatorWatch.latestCount') ?? 5, onChange: (e) => set('features.creatorWatch.latestCount', Number(e.target.value || 1)) }),
            ),
            h(Row, { title: '作品白名单', desc: '逗号分隔作品 ID' },
              h('input', { className: 'dy-input wide', value: joinList(getPath(draftCfg, 'features.creatorWatch.workWhitelist')), placeholder: '例如 7705836040930126457', onChange: (e) => set('features.creatorWatch.workWhitelist', splitList(e.target.value)) })),
            h(Row, { title: '屏蔽主账号本人评论（含 @）', desc: '开启后主账号自己发的评论（即便 @ 小号）也一律不触发回复' },
              h(Switch, { on: Boolean(getPath(draftCfg, 'features.creatorWatch.blockOwnerComments')), onChange: (v) => set('features.creatorWatch.blockOwnerComments', v) })),
            h(Row, { title: '跳过已回复过的评论楼', desc: '避免大号回复后机器人再插嘴，或小号重复回同一楼' },
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(getPath(draftCfg, 'features.creatorWatch.skipOwnerReplied')), onChange: (v) => set('features.creatorWatch.skipOwnerReplied', v) }), '跳过大号已回'),
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(getPath(draftCfg, 'features.creatorWatch.skipAvatarReplied')), onChange: (v) => set('features.creatorWatch.skipAvatarReplied', v) }), '跳过小号已回'),
            ),
          ),
          h(
            'div',
            { className: 'dy-card' },
            h('h3', null, '记忆、人格生成与视频理解'),
            h(Row, { title: '长期记忆检索' }, h(Switch, { on: Boolean(getPath(draftCfg, 'memory.enabled')), onChange: (v) => set('memory.enabled', v) })),
            h(Row, { title: '聊天中自动生成记忆', desc: '每轮对话自动提炼记忆（按联系人/群隔离，不串话）' },
              h(Switch, { on: Boolean(getPath(draftCfg, 'memory.automaticExtraction')), onChange: (v) => set('memory.automaticExtraction', v) })),
            h(Row, { title: '允许主人在聊天中生成/修改人格', desc: '仅限主账号私信生效，绝不对陌生人/群聊/评论开放，可随时回滚' },
              h(Switch, { on: Boolean(getPath(draftCfg, 'policy.allowOwnerChatPersona')), onChange: (v) => set('policy.allowOwnerChatPersona', v) })),
            h(Row, { title: '允许 AI 自主输出 [沉默] 放弃回复', desc: '关闭后只要命中触发规则就一定会自然接话，不再由 AI 自行决定沉默不回' },
              h(Switch, { on: getPath(draftCfg, 'policy.allowSilentSkip') !== false, onChange: (v) => set('policy.allowSilentSkip', v) })),
            h(Row, { title: '允许 AI 联网搜索（DSH 原生）', desc: '仅放行只读 web_search / web_fetch 用于查热梗与实时信息；Shell/本地文件仍严格禁止' },
              h(Switch, { on: getPath(draftCfg, 'policy.allowWebSearch') !== false, onChange: (v) => set('policy.allowWebSearch', v) })),
            h(Row, { title: '关系与情绪模块' },
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(getPath(draftCfg, 'relationship.enabled')), onChange: (v) => set('relationship.enabled', v) }), '关系'),
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(getPath(draftCfg, 'mood.enabled')), onChange: (v) => set('mood.enabled', v) }), '情绪'),
            ),
            h(Row, { title: '媒体与视觉理解' },
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(getPath(draftCfg, 'media.enabled')), onChange: (v) => set('media.enabled', v) }), '启用媒体'),
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(getPath(draftCfg, 'media.visualUnderstanding')), onChange: (v) => set('media.visualUnderstanding', v) }), '视觉看图'),
              h('label', { className: 'dy-flex' }, h(Switch, { on: Boolean(getPath(draftCfg, 'media.cacheEnabled')), onChange: (v) => set('media.cacheEnabled', v) }), '同作品缓存复用'),
            ),
            h(Row, { title: '回复评论前自动看作品画面', desc: '开启后评视频自动抽帧、评图文自动看图集（同作品自动缓存不重复抽帧）' },
              h(Switch, { on: Boolean(getPath(draftCfg, 'features.triggers.requireVideoUnderstanding')), onChange: (v) => set('features.triggers.requireVideoUnderstanding', v) })),
            h(Row, { title: '私聊/群聊分享作品自动看画面', desc: '对方转发作品卡片或链接时自动抽帧/看图集，同样复用作品缓存' },
              h(Switch, { on: Boolean(getPath(draftCfg, 'features.group.understandSharedVideo')), onChange: (v) => set('features.group.understandSharedVideo', v) })),
            h(Row, { title: '自动参考作品精选热评', desc: '评论回复与私信/群聊分享视频时，自动精选 4~6 条置顶/作者/高赞热评作为语境与玩梗参考（已防注入隔离并缓存 5 分钟）' },
              h(Switch, { on: getPath(draftCfg, 'features.triggers.includeHotComments') !== false, onChange: (v) => set('features.triggers.includeHotComments', v) })),
          ),
        ),
        h(
          'div',
          { className: 'dy-card' },
          h(
            'h3',
            null,
            '高级完整 JSON 编辑器',
            h('button', { type: 'button', className: 'dy-btn sm', onClick: () => setShowJson((x) => !x) }, showJson ? '收起' : '展开编辑完整 JSON'),
          ),
          showJson
            ? h(
                Fragment,
                null,
                h('textarea', { className: 'dy-textarea', rows: 16, value: jsonText, onChange: (e) => setJsonText(e.target.value) }),
                jsonErr ? h('div', { className: 'dy-note err', style: { marginTop: 8 } }, jsonErr) : null,
                h(
                  'div',
                  { className: 'dy-flex', style: { marginTop: 8 } },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dy-btn',
                      onClick: () => {
                        try {
                          const parsed = JSON.parse(jsonText)
                          setJsonErr('')
                          setDraftCfg(parsed)
                          toast('已应用 JSON 到当前草稿，点击底部「保存设置」提交', 'ok')
                        } catch (e) {
                          setJsonErr('JSON 语法错误：' + e.message)
                        }
                      },
                    },
                    '应用到表单草稿',
                  ),
                ),
              )
            : h('div', { className: 'dy-sub' }, '所有常用开关均已在上方可视化；单条规则的冷却、模型或作品级微调仍可在此编辑完整 JSON。'),
        ),
      )
    }

    function AccountsTab({ toast, askConfirm }) {
      const [spider, setSpider] = useState(null)
      const [syncingRole, setSyncingRole] = useState('')
      const [qrState, setQrState] = useState(null)
      const qrTimerRef = useRef(null)

      const stopQrPoll = useCallback(() => {
        if (qrTimerRef.current) {
          clearInterval(qrTimerRef.current)
          qrTimerRef.current = null
        }
      }, [])

      const loadSpider = useCallback(async () => {
        try {
          const sp = await api('/spider/status')
          setSpider(sp || null)
        } catch (e) {
          setSpider({ configured: false, reachable: false, error: e.message })
        }
      }, [])
      useEffect(() => { loadSpider(); return () => stopQrPoll() }, [loadSpider, stopQrPoll])

      const QR_STATUS_LABELS = {
        starting: '正在初始化抖音签名与登录二维码（约需 15–30 秒），请稍候…',
        pending: '请使用抖音 App 扫一扫上方二维码（每 60 秒自动刷新）',
        scanned: '已扫码！请在手机抖音 App 上点击确认登录',
        throttled: '抖音短暂限频中，正在自动退避等待，请勿关闭窗口…',
        confirmed: '扫码登录成功！凭证已持久化保存',
        expired: '二维码已超时，请点击按钮重新获取',
        error: '获取或校验二维码失败',
        cancelled: '已取消本次扫码',
      }

      const startQrLogin = async (role) => {
        stopQrPoll()
        setQrState({ role, status: 'starting', loading: true })
        try {
          const r = await api('/spider/qr', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ role }),
          })
          if (!r || !r.ok) {
            const msg = (r && r.error) || '获取二维码失败'
            setQrState({ role, status: 'error', error: msg, loading: false })
            toast(msg, 'err')
            return
          }
          const sid = r.sessionId || ''
          setQrState({
            role,
            sessionId: sid,
            status: r.status || 'pending',
            qrImageDataUrl: r.qrImageDataUrl || '',
            qrUrl: r.qrUrl || '',
            loading: false,
          })
          qrTimerRef.current = setInterval(async () => {
            try {
              const st = await api('/spider/qr/status?role=' + encodeURIComponent(role) + '&sessionId=' + encodeURIComponent(sid))
              if (!st) return
              setQrState((prev) => ({
                ...(prev || { role, sessionId: sid }),
                status: st.status || (prev && prev.status) || 'pending',
                qrImageDataUrl: st.qrImageDataUrl || (prev && prev.qrImageDataUrl) || '',
                qrUrl: st.qrUrl || (prev && prev.qrUrl) || '',
                uid: st.uid || '',
                error: st.error || '',
                loading: false,
              }))
              if (st.status === 'confirmed') {
                stopQrPoll()
                toast((role === 'owner' ? '大号' : '小号') + '扫码登录成功' + (st.uid ? '（UID ' + st.uid + '）' : ''), 'ok')
                loadSpider()
              } else if (st.status === 'expired' || st.status === 'error' || st.status === 'cancelled') {
                stopQrPoll()
              }
            } catch {}
          }, 2500)
        } catch (e) {
          setQrState({ role, status: 'error', error: e.message, loading: false })
          toast('发起扫码失败：' + e.message, 'err')
        }
      }

      const syncBrowserToSpider = async (role) => {
        setSyncingRole(role)
        try {
          const r = await api('/spider/sync-browser', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ role }),
          })
          if (r && r.ok) {
            toast('已从本地浏览器同步' + (role === 'both' ? '双号' : role === 'owner' ? '大号' : '小号') + '凭证到 Spider', 'ok')
          } else {
            toast('浏览器同步部分失败，请查看状态', 'err')
          }
          loadSpider()
        } catch (e) {
          toast('同步失败：' + e.message, 'err')
        } finally {
          setSyncingRole('')
        }
      }

      const logoutSpider = async (role) => {
        const ok = await askConfirm({
          title: '退出账号登录态',
          message: '确认退出' + (role === 'owner' ? '大号' : '小号') + '的 DouYin_Spider 登录态并清除本地保存的凭证？',
          confirmLabel: '确认退出',
          danger: true,
        })
        if (!ok) return
        try {
          await api('/spider/session?role=' + encodeURIComponent(role), { method: 'DELETE' })
          if (qrState && qrState.role === role) {
            stopQrPoll()
            setQrState(null)
          }
          toast('已清除' + (role === 'owner' ? '大号' : '小号') + ' Spider 登录凭证', 'ok')
          loadSpider()
        } catch (e) { toast(e.message, 'err') }
      }

      const renderAccountCard = (role, title, subtitle, info) => {
        const logged = Boolean(info && info.loggedIn)
        return h(
          'div',
          { key: role, className: 'dy-card' },
          h(
            'h3',
            null,
            title,
            logged
              ? h('span', { className: 'dy-pill ok' }, '已登录')
              : h('span', { className: 'dy-pill warn' }, '未登录'),
          ),
          h('div', { className: 'dy-sub', style: { marginBottom: 10 } }, subtitle),
          h(
            'div',
            { className: 'dy-flex', style: { marginBottom: 12 } },
            logged && info.uid ? h('span', { className: 'dy-pill' }, 'UID ', h('code', { className: 'dy-code' }, info.uid)) : null,
            logged && info.source
              ? h('span', { className: 'dy-pill' }, info.source === 'qrcode' ? '扫码持久化' : info.source === 'browser-sync' ? '浏览器同步' : '环境变量')
              : null,
            logged && info.hasTicket && info.hasDtrait ? h('span', { className: 'dy-pill ok' }, '含完整发评票据') : null,
            role === 'avatar' && logged
              ? h('span', { className: cx('dy-pill', info.wsConnected ? 'ok' : 'warn') }, info.wsConnected ? 'WS 实时推送在线' : 'WS 连接中')
              : null,
          ),
          h(
            'div',
            { className: 'dy-flex' },
            h('button', {
              type: 'button',
              className: 'dy-btn sm primary',
              disabled: !spider || !spider.reachable || Boolean(syncingRole),
              onClick: () => syncBrowserToSpider(role),
            }, syncingRole === role ? '同步中…' : '从浏览器同步'),
            h('button', {
              type: 'button',
              className: 'dy-btn sm',
              disabled: !spider || !spider.reachable || Boolean(qrState && qrState.loading),
              onClick: () => startQrLogin(role),
            }, logged ? '重新扫码' : '扫码登录'),
            logged
              ? h('button', { type: 'button', className: 'dy-btn sm danger', onClick: () => logoutSpider(role) }, '退出登录')
              : null,
          ),
        )
      }

      return h(
        'div',
        { className: 'dy-grid' },
        h(
          'div',
          { className: 'dy-card' },
          h(
            'h3',
            null,
            '连接概览（DouYin_Spider 轻量协议后端）',
            h(
              'div',
              { className: 'dy-flex' },
              h('button', {
                type: 'button',
                className: 'dy-btn sm primary',
                disabled: !spider || !spider.reachable || Boolean(syncingRole),
                onClick: () => syncBrowserToSpider('both'),
              }, syncingRole === 'both' ? '同步中…' : '一键同步双号浏览器凭证'),
              h('button', { type: 'button', className: 'dy-btn sm', onClick: loadSpider }, '刷新状态'),
            ),
          ),
          h(
            'div',
            { className: 'dy-flex' },
            h('span', { className: 'dy-pill' }, '当前生效后端：', (spider && spider.activeBackend === 'spider') ? 'DouYin_Spider 轻量协议' : '浏览器 CDP'),
            spider && spider.reachable
              ? h('span', { className: 'dy-pill ok' }, 'Sidecar 服务在线')
              : h('span', { className: 'dy-pill warn' }, 'Sidecar 未启动'),
          ),
          !(spider && spider.reachable)
            ? h(
                'div',
                { className: 'dy-sub', style: { marginTop: 10 } },
                '当前未运行 DouYin_Spider sidecar（', (spider && spider.error) || '默认使用浏览器 CDP 后端', '）。如需启用请运行：',
                h('code', { className: 'dy-code', style: { marginLeft: 4 } }, 'docker compose -f deploy/docker-compose.yml --profile spider --profile app up -d'),
              )
            : null,
        ),
        spider && spider.reachable
          ? h(
              'div',
              { className: 'dy-grid dy-g2' },
              renderAccountCard('owner', '大号（只读 · owner）', '仅用于读取主人作品评论与通知，任何写操作都会被强制拦截（403）', spider.owner),
              renderAccountCard('avatar', '小号（读写 · avatar）', '负责实时接收私信/群聊并作为 AI 分身对外回复', spider.avatar),
            )
          : null,
        qrState
          ? h(
              'div',
              { className: 'dy-card' },
              h('h3', null, (qrState.role === 'owner' ? '大号（只读）' : '小号（读写）') + '扫码登录',
                h('button', { type: 'button', className: 'dy-btn sm', onClick: () => { stopQrPoll(); setQrState(null) } }, '关闭')),
              h(
                'div',
                { className: 'dy-flex', style: { gap: 16, alignItems: 'center' } },
                qrState.qrImageDataUrl
                  ? h('img', {
                      src: qrState.qrImageDataUrl,
                      alt: '抖音登录二维码',
                      style: { width: 176, height: 176, maxWidth: '100%', borderRadius: 8, background: '#fff', padding: 6, border: '1px solid var(--dy-line)' },
                    })
                  : null,
                h(
                  'div',
                  { style: { flex: 1, minWidth: 200 } },
                  h('div', { className: 'dy-sub' }, QR_STATUS_LABELS[qrState.status] || qrState.status),
                  qrState.error ? h('div', { style: { color: 'var(--dy-err)', marginTop: 6 } }, qrState.error) : null,
                  h(
                    'div',
                    { className: 'dy-flex', style: { marginTop: 10 } },
                    h('button', { type: 'button', className: 'dy-btn sm', onClick: () => startQrLogin(qrState.role) }, '刷新二维码'),
                  ),
                ),
              ),
            )
          : null,
      )
    }

    function SessionsHubTab({ mode, toast, askConfirm, onDraftEvent, onAddGroupWhitelist }) {
      const [sub, setSub] = useState('dsh')
      const [dshSessions, setDshSessions] = useState([])
      const [limit, setLimit] = useState(25)
      const [inbox, setInbox] = useState([])
      const [groups, setGroups] = useState([])
      const [members, setMembers] = useState(null)
      const [works, setWorks] = useState({ items: [], trigger: '', scope: '' })
      const [videos, setVideos] = useState([])
      const [err, setErr] = useState('')

      const load = useCallback(async () => {
        try {
          setErr('')
          const [s, inb, g, w, v] = await Promise.all([
            api('/sessions'),
            api('/inbox?limit=' + Number(limit || 25)),
            api('/groups'),
            api('/works'),
            api('/videos'),
          ])
          setDshSessions((s && s.items) || [])
          setInbox((inb && inb.items) || [])
          setGroups((g && g.items) || [])
          setWorks(w || { items: [], trigger: '', scope: '' })
          setVideos((v && v.items) || [])
        } catch (e) { setErr(e.message) }
      }, [limit])
      useEffect(() => { load() }, [load])

      const resetSession = async (sessionKey) => {
        const ok = await askConfirm({
          title: '重置 DSH 会话上下文',
          message: '确认重置该抖音会话的 DSH 上下文映射？下次收到新消息将新建侧栏会话。',
          confirmLabel: '确认重置',
          danger: true,
        })
        if (!ok) return
        try {
          await api('/sessions?key=' + encodeURIComponent(sessionKey), { method: 'DELETE' })
          toast('已重置会话映射', 'ok')
          load()
        } catch (e) { toast(e.message, 'err') }
      }

      const viewMembers = async (gid) => {
        try {
          const r = await api('/groups/members?groupId=' + encodeURIComponent(gid))
          setMembers({ groupId: gid, items: (r && r.items) || [] })
        } catch (e) { toast('读取群成员失败：' + e.message, 'err') }
      }

      const clearCache = async (workId) => {
        try {
          await api('/videos?workId=' + encodeURIComponent(workId), { method: 'DELETE' })
          toast('已清除作品 ' + workId + ' 视觉缓存', 'ok')
          load()
        } catch (e) { toast(e.message, 'err') }
      }

      return h(
        'div',
        { className: 'dy-grid' },
        h(
          'div',
          { className: 'dy-flex', style: { justifyContent: 'space-between' } },
          h(SubTabs, {
            active: sub,
            onChange: setSub,
            items: [
              { id: 'dsh', label: 'DSH 持久会话', count: dshSessions.length },
              { id: 'inbox', label: '入站收件箱' },
              { id: 'groups', label: '群聊列表', count: groups.length },
              { id: 'works', label: '作品与视觉缓存', count: videos.length },
            ],
          }),
          h('button', { type: 'button', className: 'dy-btn sm', onClick: load }, '刷新'),
        ),
        err ? h('div', { className: 'dy-note err' }, err) : null,
        sub === 'dsh'
          ? h(
              'div',
              { className: 'dy-card' },
              h('h3', null, 'DSH 侧栏持久会话（抖音分身 · Douyin）', h('span', { className: 'dy-sub' }, '共 ', dshSessions.length, ' 个会话')),
              h(
                'div',
                { className: 'dy-table-wrap' },
                h(
                  'table',
                  { className: 'dy-table' },
                  h('thead', null, h('tr', null, h('th', null, '会话标题'), h('th', null, '场景'), h('th', null, 'DSH 会话 ID'), h('th', null, '最近活跃'), h('th', null, '操作'))),
                  h(
                    'tbody',
                    null,
                    dshSessions.length
                      ? dshSessions.map((s) =>
                          h(
                            'tr',
                            { key: s.session_key },
                            h('td', null, s.title || s.session_key),
                            h('td', null, h('span', { className: 'dy-pill' }, s.surface === 'dm' ? '私信' : s.surface === 'group' ? '群聊' : '作品评论')),
                            h('td', null, h('code', { className: 'dy-code' }, String(s.dsh_session_id || '').slice(-12))),
                            h('td', null, fmtTime(s.updated_at)),
                            h('td', null, h('button', { type: 'button', className: 'dy-btn sm danger', onClick: () => resetSession(s.session_key) }, '重置上下文')),
                          ),
                        )
                      : h('tr', null, h('td', { colSpan: 5, className: 'dy-sub' }, '暂无持久化会话（收到私信、群聊或评论后将自动出现在 DSH 左侧「抖音分身 · Douyin」工作区）')),
                  ),
                ),
              ),
            )
          : null,
        sub === 'inbox'
          ? h(
              'div',
              { className: 'dy-grid' },
              h(
                'div',
                { className: 'dy-flex' },
                h('span', { className: 'dy-sub' }, '显示条数'),
                h('select', { className: 'dy-select', value: limit, onChange: (e) => setLimit(Number(e.target.value)) },
                  [20, 50, 100].map((n) => h('option', { key: n, value: n }, n + ' 条'))),
              ),
              inbox.length
                ? inbox.map((e) =>
                    h(
                      'div',
                      { key: e.id, className: 'dy-card' },
                      h(
                        'div',
                        { className: 'dy-flex', style: { justifyContent: 'space-between' } },
                        h('div', { className: 'dy-flex' },
                          h('span', { className: 'dy-pill' }, labelOf(EVENT_TYPE_LABELS, e.type)),
                          h('span', { className: 'dy-sub' }, fmtTime(e.at), ' · 接收=', labelOf(ROLE_LABELS, e.received_by), ' · 状态=', labelOf(STATUS_LABELS, e.status), ' · 可信度=', labelOf(CONFIDENCE_LABELS, e.confidence)),
                        ),
                        e.status === 'recorded' && mode === 'draft'
                          ? h('button', { type: 'button', className: 'dy-btn sm', onClick: () => onDraftEvent(e.id) }, '生成草稿')
                          : null,
                      ),
                      e.work_id ? h('div', { className: 'dy-sub', style: { marginTop: 4 } }, '作品 ', h('code', { className: 'dy-code' }, e.work_id), e.comment_id ? [' · 评论 ', h('code', { key: 'c', className: 'dy-code' }, e.comment_id)] : null) : null,
                      h(
                        'div',
                        { className: 'dy-flex', style: { marginTop: 8 } },
                        ((e.audit) || []).map((a, idx) =>
                          h('span', { key: idx, className: 'dy-pill' }, labelOf(STAGE_LABELS, a.stage), ' · ', a.decision, a.reason ? ' · ' + a.reason : ''),
                        ),
                      ),
                    ),
                  )
                : h('div', { className: 'dy-card dy-sub' }, '暂无记录'),
            )
          : null,
        sub === 'groups'
          ? h(
              'div',
              { className: 'dy-card' },
              h('h3', null, '群聊列表'),
              h(
                'div',
                { className: 'dy-table-wrap' },
                h(
                  'table',
                  { className: 'dy-table' },
                  h('thead', null, h('tr', null, h('th', null, '群 ID'), h('th', null, '成员数'), h('th', null, '更新时间'), h('th', null, '策略'), h('th', null, '操作'))),
                  h(
                    'tbody',
                    null,
                    groups.length
                      ? groups.map((g) =>
                          h(
                            'tr',
                            { key: g.groupId },
                            h('td', null, h('code', { className: 'dy-code' }, g.groupId)),
                            h('td', null, g.members),
                            h('td', null, fmtTime(g.updatedAt)),
                            h('td', null, g.configured ? '独立配置' : '继承全局'),
                            h(
                              'td',
                              { className: 'dy-flex' },
                              h('button', { type: 'button', className: 'dy-btn sm', onClick: () => viewMembers(g.groupId) }, '成员'),
                              h('button', { type: 'button', className: 'dy-btn sm', onClick: () => onAddGroupWhitelist(g.groupId) }, '加白名单'),
                            ),
                          ),
                        )
                      : h('tr', null, h('td', { colSpan: 5, className: 'dy-sub' }, '暂无群数据（收到群消息后自动入库）')),
                  ),
                ),
              ),
              members
                ? h(
                    'div',
                    { style: { marginTop: 12 } },
                    h('div', { className: 'dy-sub', style: { marginBottom: 6 } }, '群成员 · ', h('code', { className: 'dy-code' }, members.groupId)),
                    h(
                      'div',
                      { className: 'dy-flex' },
                      members.items.map((m) => h('span', { key: m.uid, className: 'dy-pill' }, m.name || m.uid, '（', labelOf(ROLE_LABELS, m.role || 'member'), '）')),
                    ),
                  )
                : null,
            )
          : null,
        sub === 'works'
          ? h(
              'div',
              { className: 'dy-grid' },
              h(
                'div',
                { className: 'dy-card' },
                h('h3', null, '主人作品监控', h('span', { className: 'dy-sub' }, '范围=', (SCOPE_OPTIONS.find(([k]) => k === works.scope) || ['', works.scope || '—'])[1], ' · 触发=', labelOf(TRIGGER_LABELS, works.trigger))),
                h(
                  'div',
                  { className: 'dy-table-wrap' },
                  h(
                    'table',
                    { className: 'dy-table' },
                    h('thead', null, h('tr', null, h('th', null, '作品 ID'), h('th', null, '状态'), h('th', null, '评论事件'), h('th', null, '视觉缓存'), h('th', null, '操作'))),
                    h(
                      'tbody',
                      null,
                      (works.items || []).length
                        ? works.items.map((w) =>
                            h(
                              'tr',
                              { key: w.workId },
                              h('td', null, h('code', { className: 'dy-code' }, w.workId)),
                              h('td', null, w.monitorEnabled ? h('span', { className: 'dy-pill ok' }, '监控中') : h('span', { className: 'dy-pill' }, '已暂停')),
                              h('td', null, w.comments),
                              h('td', null, w.cachedAt ? fmtTime(w.cachedAt) + ' (' + w.cacheVersions + '版)' : '—'),
                              h('td', null, h('button', { type: 'button', className: 'dy-btn sm danger', onClick: () => clearCache(w.workId) }, '清缓存')),
                            ),
                          )
                        : h('tr', null, h('td', { colSpan: 5, className: 'dy-sub' }, '尚未配置指定作品 ID（可在「自动化设置」中配置白名单或自动发现）')),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dy-card' },
                h('h3', null, '作品视觉理解缓存库（评论 / 分享跨场景复用）', h('span', { className: 'dy-sub' }, '共 ', videos.length, ' 条')),
                h(
                  'div',
                  { className: 'dy-table-wrap' },
                  h(
                    'table',
                    { className: 'dy-table' },
                    h('thead', null, h('tr', null, h('th', null, '作品 ID'), h('th', null, '模型'), h('th', null, '摘要'), h('th', null, '帧数'), h('th', null, '操作'))),
                    h(
                      'tbody',
                      null,
                      videos.length
                        ? videos.map((v) =>
                            h(
                              'tr',
                              { key: v.workId + ':' + v.modelVersion },
                              h('td', null, h('code', { className: 'dy-code' }, v.workId)),
                              h('td', null, v.modelVersion),
                              h('td', null, (v.summary || '').slice(0, 90) || '—'),
                              h('td', null, (v.frames || []).length),
                              h('td', null, h('button', { type: 'button', className: 'dy-btn sm danger', onClick: () => clearCache(v.workId) }, '清除')),
                            ),
                          )
                        : h('tr', null, h('td', { colSpan: 5, className: 'dy-sub' }, '暂无作品视觉理解缓存')),
                    ),
                  ),
                ),
              ),
            )
          : null,
      )
    }

    function PersonaAssetsTab({ toast, askPrompt, onChanged, draftCfg, setDraftCfg }) {
      const [sub, setSub] = useState('persona')
      const [name, setName] = useState('')
      const [identity, setIdentity] = useState('')
      const [traits, setTraits] = useState('')
      const [style, setStyle] = useState('')
      const [prompt, setPrompt] = useState('')
      const [version, setVersion] = useState(0)
      const [versions, setVersions] = useState([])

      const [scope, setScope] = useState('')
      const [scopes, setScopes] = useState([])
      const [q, setQ] = useState('')
      const [mems, setMems] = useState([])
      const [stickers, setStickers] = useState([])
      const [contacts, setContacts] = useState([])

      const loadPersona = useCallback(async () => {
        try {
          const r = await api('/persona')
          setPrompt((r && r.prompt) || '（尚未配置人格）')
          setVersions((r && r.versions) || [])
          if (r && r.active) {
            setVersion(r.active.version || 0)
            setName(r.active.name || '')
            setIdentity(r.active.identity || '')
            setTraits((r.active.traits || []).join(', '))
            setStyle(r.active.style || '')
          }
        } catch (e) { toast('读取人格失败：' + e.message, 'err') }
      }, [toast])

      const loadMems = useCallback(async (overrideScope, overrideQ) => {
        try {
          const s = overrideScope !== undefined ? overrideScope : scope
          const kw = overrideQ !== undefined ? overrideQ : q
          const qs = new URLSearchParams()
          if (s.trim()) qs.set('scope', s.trim())
          if (kw.trim()) qs.set('q', kw.trim())
          const r = await api('/memory' + (qs.toString() ? '?' + qs.toString() : ''))
          setMems((r && r.items) || [])
          if (r && Array.isArray(r.scopes)) setScopes(r.scopes)
        } catch (e) { toast('查询记忆失败：' + e.message, 'err') }
      }, [scope, q, toast])

      const loadStickers = useCallback(async () => {
        try {
          const r = await api('/stickers')
          setStickers((r && r.items) || [])
        } catch (e) { toast('读取表情包失败：' + e.message, 'err') }
      }, [toast])

      const loadContacts = useCallback(async () => {
        try {
          const r = await api('/contacts')
          setContacts((r && r.items) || [])
        } catch (e) { toast('读取联系人失败：' + e.message, 'err') }
      }, [toast])

      useEffect(() => {
        loadPersona()
        loadMems('', '')
        loadStickers()
        loadContacts()
      }, [loadPersona, loadStickers, loadContacts])

      const savePersona = async () => {
        try {
          const r = await api('/persona', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: name.trim(), identity: identity.trim(), style: style.trim(), traits: splitList(traits) }),
          })
          toast('人格已发布为 v' + r.version, 'ok')
          loadPersona()
          onChanged && onChanged()
        } catch (e) { toast('保存失败：' + e.message, 'err') }
      }

      const rollbackPersona = async (v) => {
        try {
          await api('/persona', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ rollbackVersion: v }),
          })
          toast('已回滚到人格 v' + v, 'ok')
          loadPersona()
          onChanged && onChanged()
        } catch (e) { toast('回滚失败：' + e.message, 'err') }
      }

      const delMem = async (id) => {
        try {
          await api('/memory?id=' + encodeURIComponent(id), { method: 'DELETE' })
          toast('记忆已删除', 'ok')
          loadMems()
        } catch (e) { toast(e.message, 'err') }
      }

      const [stickerEditor, setStickerEditor] = useState(null)
      const [analyzingMd5, setAnalyzingMd5] = useState('')

      const editSticker = (st) => {
        setStickerEditor({
          md5: st.md5,
          name: st.name || '表情',
          tags: (st.tags || []).join(', '),
          desc: st.desc || '',
        })
      }

      const saveStickerEdit = async () => {
        if (!stickerEditor) return
        try {
          await api('/stickers', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              md5: stickerEditor.md5,
              name: stickerEditor.name,
              tags: splitList(stickerEditor.tags),
              desc: stickerEditor.desc,
            }),
          })
          toast('表情包信息已更新', 'ok')
          setStickerEditor(null)
          loadStickers()
        } catch (e) { toast(e.message, 'err') }
      }

      const analyzeSticker = async (st) => {
        setAnalyzingMd5(st.md5)
        try {
          await api('/stickers/analyze', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ md5: st.md5 }),
          })
          toast('AI 识图打标已完成', 'ok')
          loadStickers()
        } catch (e) { toast(e.message, 'err') }
        finally { setAnalyzingMd5('') }
      }

      const delSticker = async (md5) => {
        try {
          await api('/stickers?md5=' + encodeURIComponent(md5), { method: 'DELETE' })
          toast('已删除表情包', 'ok')
          loadStickers()
        } catch (e) { toast(e.message, 'err') }
      }

      const setOverride = async (uid, autoReply) => {
        try {
          await api('/contacts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uid, autoReply }) })
          toast('已更新联系人 ' + uid + ' 自动回复=' + (autoReply ? '允许' : '禁止'), 'ok')
          loadContacts()
        } catch (e) { toast(e.message, 'err') }
      }

      return h(
        'div',
        { className: 'dy-grid' },
        h(
          'div',
          { className: 'dy-flex', style: { justifyContent: 'space-between' } },
          h(SubTabs, {
            active: sub,
            onChange: setSub,
            items: [
              { id: 'persona', label: 'AI 人格' },
              { id: 'memory', label: '长期记忆', count: mems.length },
              { id: 'stickers', label: '表情包库', count: stickers.length },
              { id: 'contacts', label: '联系人档案', count: contacts.length },
            ],
          }),
          h('button', {
            type: 'button',
            className: 'dy-btn sm',
            onClick: () => {
              if (sub === 'persona') loadPersona()
              else if (sub === 'memory') loadMems()
              else if (sub === 'stickers') loadStickers()
              else loadContacts()
            },
          }, '刷新'),
        ),
        sub === 'persona'
          ? h(
              'div',
              { className: 'dy-card' },
              h('h3', null, 'AI 分身人格配置', h('span', { className: 'dy-pill' }, '当前 v', version)),
              draftCfg
                ? h(Row, { title: '允许主人在聊天中生成/修改人格', desc: '开启后主账号在私信里直接说出人设要求即可自动生成新版本（需点底部保存设置生效）' },
                    h(Switch, { on: Boolean(getPath(draftCfg, 'policy.allowOwnerChatPersona')), onChange: (v) => setDraftCfg((cur) => setPath(cur, 'policy.allowOwnerChatPersona', v)) }))
                : null,
              h(Row, { title: '名称' }, h('input', { className: 'dy-input', value: name, placeholder: '例如 西街长安', onChange: (e) => setName(e.target.value) })),
              h(Row, { title: '身份说明', desc: '系统会自动附加 AI 分身透明声明' }, h('input', { className: 'dy-input wide', value: identity, placeholder: '例如 抖音上的 AI 分身助手', onChange: (e) => setIdentity(e.target.value) })),
              h(Row, { title: '性格标签', desc: '逗号分隔' }, h('input', { className: 'dy-input wide', value: traits, placeholder: '自然, 简洁, 友善', onChange: (e) => setTraits(e.target.value) })),
              h(Row, { title: '表达风格' }, h('input', { className: 'dy-input wide', value: style, placeholder: '短句口语，不堆官话', onChange: (e) => setStyle(e.target.value) })),
              h(
                'div',
                { className: 'dy-flex', style: { marginTop: 10 } },
                h('button', { type: 'button', className: 'dy-btn primary', onClick: savePersona }, '保存为新版本'),
                versions.length > 1
                  ? versions
                      .filter((v) => v !== version)
                      .slice(0, 6)
                      .map((v) =>
                        h('button', { key: v, type: 'button', className: 'dy-btn sm', onClick: () => rollbackPersona(v) }, '回滚到 v' + v),
                      )
                  : null,
              ),
              h('div', { className: 'dy-sub', style: { marginTop: 12 } }, '当前生效 Prompt 预览：'),
              h('pre', { className: 'dy-code', style: { display: 'block', padding: 10, whiteSpace: 'pre-wrap', marginTop: 4 } }, prompt),
            )
          : null,
        sub === 'memory'
          ? h(
              'div',
              { className: 'dy-card' },
              h('h3', null, '长期记忆检索与管理（私信 / 群 / 公开严格隔离）', h('span', { className: 'dy-sub' }, '共 ', mems.length, ' 条')),
              h(
                'div',
                { className: 'dy-flex', style: { marginBottom: 10 } },
                h(
                  'select',
                  {
                    className: 'dy-select',
                    value: scope,
                    onChange: (e) => {
                      const next = e.target.value
                      setScope(next)
                      loadMems(next, q)
                    },
                  },
                  h('option', { value: '' }, '全部范围'),
                  scopes.map((s) => h('option', { key: s, value: s }, s)),
                ),
                h('input', {
                  className: 'dy-input',
                  value: q,
                  placeholder: '关键词检索（留空列出全部）',
                  onChange: (e) => setQ(e.target.value),
                  onKeyDown: (e) => { if (e.key === 'Enter') loadMems() },
                }),
                h('button', { type: 'button', className: 'dy-btn primary', onClick: () => loadMems() }, '查询'),
                (scope || q)
                  ? h('button', { type: 'button', className: 'dy-btn', onClick: () => { setScope(''); setQ(''); loadMems('', '') } }, '重置')
                  : null,
              ),
              h(
                'div',
                { className: 'dy-table-wrap' },
                h(
                  'table',
                  { className: 'dy-table' },
                  h('thead', null, h('tr', null, h('th', null, '范围'), h('th', null, '类型'), h('th', null, '内容'), h('th', null, '权重'), h('th', null, '操作'))),
                  h(
                    'tbody',
                    null,
                    mems.length
                      ? mems.map((m) =>
                          h(
                            'tr',
                            { key: m.id },
                            h('td', null, h('code', { className: 'dy-code' }, m.scope)),
                            h('td', null, m.kind),
                            h('td', null, m.text),
                            h('td', null, Number(m.importance || 0).toFixed(2)),
                            h('td', null, h('button', { type: 'button', className: 'dy-btn sm danger', onClick: () => delMem(m.id) }, '删除')),
                          ),
                        )
                      : h('tr', null, h('td', { colSpan: 5, className: 'dy-sub' }, '暂无匹配的记忆条目')),
                  ),
                ),
              ),
            )
          : null,
        sub === 'stickers'
          ? h(
              'div',
              { className: 'dy-card' },
              h('h3', null, '表情包库（自动收藏 · AI 识图语义标注）', h('span', { className: 'dy-sub' }, '共 ', stickers.length, ' 张')),
              h('div', { className: 'dy-sub', style: { marginBottom: 10 } }, '收到抖音表情包时自动收藏并由 AI 异步识图生成标签与梗含义描述；普通照片绝不会收入。'),
              stickers.length
                ? h(
                    'div',
                    { className: 'dy-sticker-grid' },
                    stickers.map((st) =>
                      h(
                        'div',
                        { key: st.md5, className: 'dy-sticker-card' },
                        h('img', { className: 'dy-sticker-img', src: stickerImgUrl(st.md5), alt: st.name || '表情', loading: 'lazy' }),
                        h('div', { style: { fontWeight: 600, fontSize: 12.5 } }, st.name || '表情'),
                        h('div', { className: 'dy-sub', style: { fontSize: 11.5 } }, ((st.tags || []).length ? st.tags.join(' / ') : '无标签') + ' · 用过 ' + (st.uses || 0) + ' 次'),
                        st.desc
                          ? h('div', { className: 'dy-sub', style: { fontSize: 11.5, lineHeight: 1.4 } }, st.desc)
                          : h('div', { className: 'dy-sub', style: { fontSize: 11, opacity: 0.7 } }, '暂无语义描述，可点「AI 识图」生成'),
                        h(
                          'div',
                          { className: 'dy-flex', style: { marginTop: 'auto' } },
                          h('button', { type: 'button', className: 'dy-btn sm', disabled: analyzingMd5 === st.md5, onClick: () => analyzeSticker(st) }, analyzingMd5 === st.md5 ? '识图中…' : 'AI 识图'),
                          h('button', { type: 'button', className: 'dy-btn sm', onClick: () => editSticker(st) }, '编辑'),
                          h('button', { type: 'button', className: 'dy-btn sm danger', onClick: () => delSticker(st.md5) }, '删除'),
                        ),
                      ),
                    ),
                  )
                : h('div', { className: 'dy-sub' }, '暂无表情包'),
              stickerEditor
                ? h(
                    'div',
                    { className: 'dy-modal-mask', onClick: (e) => { if (e.target === e.currentTarget) setStickerEditor(null) } },
                    h(
                      'div',
                      { className: 'dy-modal', role: 'dialog', 'aria-modal': 'true' },
                      h('div', { className: 'dy-modal-title' }, '编辑表情包语义与标签'),
                      h('div', { className: 'dy-grid', style: { gap: 8 } },
                        h('label', null,
                          h('div', { className: 'dy-sub', style: { marginBottom: 4 } }, '名称'),
                          h('input', { className: 'dy-input', style: { width: '100%' }, value: stickerEditor.name, onChange: (e) => setStickerEditor((cur) => Object.assign({}, cur, { name: e.target.value })) }),
                        ),
                        h('label', null,
                          h('div', { className: 'dy-sub', style: { marginBottom: 4 } }, '标签（逗号分隔）'),
                          h('input', { className: 'dy-input', style: { width: '100%' }, value: stickerEditor.tags, placeholder: '例如：早晚安, 调侃, 玩梗', onChange: (e) => setStickerEditor((cur) => Object.assign({}, cur, { tags: e.target.value })) }),
                        ),
                        h('label', null,
                          h('div', { className: 'dy-sub', style: { marginBottom: 4 } }, '语义描述（画面、配字、梗含义与适用语境）'),
                          h('textarea', { className: 'dy-textarea', rows: 3, value: stickerEditor.desc, placeholder: '例如：熊猫头斜眼比赞配字"你小子真刑"，适合调侃朋友', onChange: (e) => setStickerEditor((cur) => Object.assign({}, cur, { desc: e.target.value })) }),
                        ),
                      ),
                      h(
                        'div',
                        { className: 'dy-modal-actions' },
                        h('button', { type: 'button', className: 'dy-btn', onClick: () => setStickerEditor(null) }, '取消'),
                        h('button', { type: 'button', className: 'dy-btn primary', onClick: saveStickerEdit }, '保存'),
                      ),
                    ),
                  )
                : null,
            )
          : null,
        sub === 'contacts'
          ? h(
              'div',
              { className: 'dy-card' },
              h('h3', null, '联系人与隔离档案', h('span', { className: 'dy-sub' }, '共 ', contacts.length, ' 人')),
              h(
                'div',
                { className: 'dy-table-wrap' },
                h(
                  'table',
                  { className: 'dy-table' },
                  h('thead', null, h('tr', null, h('th', null, 'UID'), h('th', null, '关系'), h('th', null, '事件 / 记忆'), h('th', null, '摘要'), h('th', null, '最后出现'), h('th', null, '快捷策略'))),
                  h(
                    'tbody',
                    null,
                    contacts.length
                      ? contacts.map((c) =>
                          h(
                            'tr',
                            { key: c.uid },
                            h('td', null, h('code', { className: 'dy-code' }, c.uid)),
                            h('td', null, c.relation || '—'),
                            h('td', null, String(c.events || 0) + ' / ' + String(c.memories || 0)),
                            h('td', null, c.summary || (c.facts && c.facts.join('；')) || '—'),
                            h('td', null, fmtTime(c.last_seen)),
                            h(
                              'td',
                              { className: 'dy-flex' },
                              h('button', { type: 'button', className: 'dy-btn sm', onClick: () => setOverride(c.uid, true) }, '允许自动'),
                              h('button', { type: 'button', className: 'dy-btn sm danger', onClick: () => setOverride(c.uid, false) }, '禁自动'),
                            ),
                          ),
                        )
                      : h('tr', null, h('td', { colSpan: 6, className: 'dy-sub' }, '暂无联系人记录')),
                  ),
                ),
              ),
            )
          : null,
      )
    }

    function SystemTab() {
      const [caps, setCaps] = useState([])
      const [upstream, setUpstream] = useState([])
      const [err, setErr] = useState('')

      const load = useCallback(async () => {
        try {
          setErr('')
          const [c, u] = await Promise.all([api('/capabilities'), api('/upstream')])
          setCaps((c && c.items) || [])
          setUpstream((u && u.items) || [])
        } catch (e) { setErr(e.message) }
      }, [])
      useEffect(() => { load() }, [load])

      const okCount = caps.filter((c) => ['full', '真实环境验证', '已实现'].includes(c.support)).length
      const warnCount = caps.filter((c) => ['partial', '部分支持', 'Mock 验证'].includes(c.support)).length
      const errCount = caps.length - okCount - warnCount

      return h(
        'div',
        { className: 'dy-grid' },
        err ? h('div', { className: 'dy-note err' }, err) : null,
        h(
          'div',
          { className: 'dy-card' },
          h('h3', null, '底层通道运行态', h('button', { type: 'button', className: 'dy-btn sm', onClick: load }, '刷新')),
          h(
            'div',
            { className: 'dy-flex' },
            upstream.length
              ? upstream.map((u) =>
                  h('span', { key: u.role, className: 'dy-pill ok' }, labelOf(ROLE_LABELS, u.role), ' · 后端=', u.backend, (u.methods || []).length ? ' · ' + u.methods.length + ' 方法' : ''),
                )
              : h('span', { className: 'dy-sub' }, '未检测到通道'),
          ),
        ),
        h(
          'div',
          { className: 'dy-card' },
          h(
            'h3',
            null,
            '实时能力探测清单',
            h(
              'div',
              { className: 'dy-flex' },
              h('span', { className: 'dy-pill ok' }, '就绪 ', okCount),
              warnCount ? h('span', { className: 'dy-pill warn' }, '部分 ', warnCount) : null,
              errCount ? h('span', { className: 'dy-pill err' }, '未就绪 ', errCount) : null,
            ),
          ),
          h(
            'div',
            { className: 'dy-table-wrap' },
            h(
              'table',
              { className: 'dy-table' },
              h('thead', null, h('tr', null, h('th', null, '能力 ID'), h('th', null, '状态'), h('th', null, '说明'))),
              h(
                'tbody',
                null,
                caps.map((c) =>
                  h(
                    'tr',
                    { key: c.id },
                    h('td', null, h('code', { className: 'dy-code' }, c.id)),
                    h('td', null, h('span', {
                      className: cx(
                        'dy-pill',
                        c.support === 'full' || c.support === '真实环境验证' || c.support === '已实现'
                          ? 'ok'
                          : c.support === 'partial' || c.support === '部分支持' || c.support === 'Mock 验证'
                            ? 'warn'
                            : 'err',
                      ),
                    }, c.support)),
                    h('td', { className: 'dy-sub' }, c.reason || '—'),
                  ),
                ),
              ),
            ),
          ),
        ),
      )
    }

    // ---------------- 主页面 ----------------
    function DouyinPage() {
      ensureStyle()
      const [tab, setTab] = useState(() => {
        try {
          const saved = localStorage.getItem('dybot.tab') || 'overview'
          const mapped = LEGACY_TAB_MAP[saved] || saved
          return TABS.some((t) => t.id === mapped) ? mapped : 'overview'
        } catch {
          return 'overview'
        }
      })
      const [dash, setDash] = useState(null)
      const [sys, setSys] = useState(null)
      const [recent, setRecent] = useState([])
      const [pendingCount, setPendingCount] = useState(0)
      const [cfg, setCfg] = useState(null)
      const [draftCfg, setDraftCfg] = useState(null)
      const [needToken, setNeedToken] = useState(false)
      const [tokenDraft, setTokenDraft] = useState(getSavedToken)
      const [loadErr, setLoadErr] = useState('')
      const [toastMsg, setToastMsg] = useState(null)
      const [dialog, setDialog] = useState(null)
      const dialogResolver = useRef(null)
      const dirtyRef = useRef(false)
      const toastTimer = useRef(null)

      const closeDialog = useCallback((result) => {
        const resolve = dialogResolver.current
        dialogResolver.current = null
        setDialog(null)
        if (resolve) resolve(result)
      }, [])

      const askConfirm = useCallback((opts) => new Promise((resolve) => {
        if (dialogResolver.current) dialogResolver.current(false)
        dialogResolver.current = resolve
        setDialog(Object.assign({ kind: 'confirm' }, opts))
      }), [])

      const askPrompt = useCallback((opts) => new Promise((resolve) => {
        if (dialogResolver.current) dialogResolver.current(null)
        dialogResolver.current = resolve
        setDialog(Object.assign({ kind: 'prompt' }, opts))
      }), [])

      const toast = useCallback((text, kind) => {
        setToastMsg({ text, kind: kind || '' })
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToastMsg(null), 3200)
      }, [])

      const reload = useCallback(async () => {
        try {
          const [d, s, inb, dr, c] = await Promise.all([
            api('/dashboard'),
            api('/system'),
            api('/inbox?limit=10'),
            api('/drafts?status=pending'),
            api('/config'),
          ])
          setNeedToken(false)
          setLoadErr('')
          setDash(d)
          setSys(s)
          setRecent((inb && inb.items) || [])
          setPendingCount(((dr && dr.items) || []).length)
          setCfg(c)
          if (!dirtyRef.current) setDraftCfg(clone(c))
        } catch (e) {
          if (e && e.status === 401) setNeedToken(true)
          setLoadErr(e.message || '加载失败')
        }
      }, [])

      useEffect(() => {
        reload()
        const t = setInterval(reload, 8000)
        return () => clearInterval(t)
      }, [reload])

      const dirty = useMemo(() => Boolean(cfg && draftCfg) && JSON.stringify(cfg) !== JSON.stringify(draftCfg), [cfg, draftCfg])
      dirtyRef.current = dirty

      const saveConfig = useCallback(async (override) => {
        const body = override || draftCfg
        if (!body) return false
        try {
          const r = await api('/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
          dirtyRef.current = false
          setCfg(clone(body))
          setDraftCfg(clone(body))
          toast('配置已保存并即时生效' + (r && r.warnings && r.warnings.length ? '（' + r.warnings.length + ' 条提醒）' : ''), 'ok')
          reload()
          return true
        } catch (e) {
          toast('保存失败：' + e.message, 'err')
          return false
        }
      }, [draftCfg, reload, toast])

      useEffect(() => {
        const onKey = (e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && dirtyRef.current) {
            e.preventDefault()
            saveConfig()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [saveConfig])

      const switchMode = async (nextMode) => {
        if (!cfg || cfg.runtime.mode === nextMode) return
        if (nextMode === 'approval' || nextMode === 'auto') {
          const ok = await askConfirm({
            title: '切换运行模式',
            message: '确认切换到「' + MODE_META[nextMode].label + '」模式？' + MODE_META[nextMode].desc,
            confirmLabel: '确认切换',
          })
          if (!ok) return
        }
        const base = dirtyRef.current ? draftCfg : clone(cfg)
        await saveConfig(setPath(base, 'runtime.mode', nextMode))
      }

      const toggleStop = async () => {
        if (!dash) return
        const nextOn = !dash.emergencyStop
        const ok = await askConfirm({
          title: nextOn ? '启用全局急停' : '解除全局急停',
          message: nextOn ? '确认启用急停？将立刻阻止一切未发出的回复。' : '确认解除急停并恢复按当前模式运行？',
          confirmLabel: nextOn ? '立即急停' : '解除急停',
          danger: nextOn,
        })
        if (!ok) return
        try {
          await api('/emergency-stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: nextOn }) })
          toast(nextOn ? '已开启急停' : '已解除急停', nextOn ? 'err' : 'ok')
          reload()
        } catch (e) { toast(e.message, 'err') }
      }

      const triggerDraftEvent = async (id) => {
        try {
          const r = await api('/inbox/draft', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })
          toast('草稿结果：' + ((r && (r.reason || r.status)) || 'ok'), 'ok')
          reload()
        } catch (e) { toast(e.message, 'err') }
      }

      const addGroupWhitelist = (gid) => {
        const base = draftCfg || cfg
        if (!base) return
        const cur = getPath(base, 'features.group.whitelist') || []
        if (cur.includes(gid)) { toast('该群已在白名单中', ''); return }
        setDraftCfg(setPath(base, 'features.group.whitelist', [...cur, gid]))
        setTab('automation')
        toast('已将群 ' + gid + ' 加入白名单草稿，点击底部「保存设置」生效', 'ok')
      }

      const go = (id) => {
        setTab(id)
        try { localStorage.setItem('dybot.tab', id) } catch {}
      }

      if (needToken) {
        return h(
          'div',
          { className: 'dy-root' },
          h(
            'div',
            { className: 'dy-wrap' },
            h(
              'div',
              { className: 'dy-card', style: { maxWidth: 480, margin: '48px auto' } },
              h('h3', null, '输入管理员令牌以解锁抖音分身控制台'),
              h('p', { className: 'dy-sub' }, '未检测到当前会话的 DSH 登录态，请输入 DYBO_ADMIN_TOKEN（仅保存在当前标签页 sessionStorage）。'),
              h(
                'div',
                { className: 'dy-flex', style: { marginTop: 12 } },
                h('input', {
                  className: 'dy-input',
                  type: 'password',
                  placeholder: 'DYBO_ADMIN_TOKEN',
                  value: tokenDraft,
                  onChange: (e) => setTokenDraft(e.target.value),
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dy-btn primary',
                    onClick: () => {
                      saveToken(tokenDraft.trim())
                      reload()
                    },
                  },
                  '解锁',
                ),
                h('a', { className: 'dy-btn', href: '/console', target: '_blank', rel: 'noreferrer' }, '打开独立 /console'),
              ),
            ),
          ),
        )
      }

      if (!dash || !cfg) {
        return h(
          'div',
          { className: 'dy-root' },
          h(
            'div',
            { className: 'dy-wrap' },
            loadErr
              ? h('div', { className: 'dy-note err' }, '无法连接抖音分身接口：', loadErr, ' ', h('button', { type: 'button', className: 'dy-btn sm', onClick: reload }, '重试'))
              : h('div', { className: 'dy-card dy-sub' }, '正在加载抖音分身控制台…'),
          ),
        )
      }

      const modeInfo = MODE_META[dash.mode] || { label: dash.mode, cls: '', desc: '' }

      return h(
        'div',
        { className: 'dy-root' },
        h(
          'div',
          { className: 'dy-wrap' },
          h(
            'div',
            { className: 'dy-hero' },
            h('div', { className: 'dy-badge' }, h(DouyinIcon, { size: 26 })),
            h(
              'div',
              { className: 'dy-hero-main' },
              h('h1', null, '抖音分身控制台'),
              h('div', { className: 'dy-sub' }, '大号（只读） ', dash.accounts.owner.uid || '未配置', ' · 小号（读写） ', dash.accounts.avatar.uid || '未配置', ' · 人格 v', dash.personaVersion),
              h(
                'div',
                { className: 'dy-pills' },
                h('span', { className: cx('dy-pill', modeInfo.cls) }, h('i', { className: cx('dy-dot', modeInfo.cls) }), '模式：', modeInfo.label),
                dash.emergencyStop ? h('span', { className: 'dy-pill err' }, h('i', { className: 'dy-dot err' }), '已急停') : null,
                pendingCount > 0 ? h('span', { className: 'dy-pill warn' }, '待审草稿：', pendingCount) : null,
              ),
            ),
            h(
              'div',
              { className: 'dy-hero-side' },
              h(
                'div',
                { className: 'dy-seg', role: 'group', 'aria-label': '运行模式' },
                ['observe', 'draft', 'approval', 'auto'].map((m) =>
                  h('button', { key: m, type: 'button', className: cx(dash.mode === m && 'on'), onClick: () => switchMode(m) }, MODE_META[m].label),
                ),
              ),
              h(
                'div',
                { className: 'dy-flex' },
                h('button', { type: 'button', className: cx('dy-btn danger', dash.emergencyStop && 'solid'), onClick: toggleStop }, dash.emergencyStop ? '解除急停' : '一键急停'),
                h('a', { className: 'dy-btn', href: '/console', target: '_blank', rel: 'noreferrer' }, '独立 /console'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'dy-tabs', role: 'tablist' },
            TABS.map((t) =>
              h(
                'button',
                { key: t.id, type: 'button', role: 'tab', 'aria-selected': tab === t.id, className: cx('dy-tab', tab === t.id && 'on'), onClick: () => go(t.id) },
                t.label,
                t.id === 'drafts' && pendingCount > 0 ? h('span', { className: 'dy-count' }, pendingCount) : null,
              ),
            ),
          ),
          tab === 'overview' ? h(OverviewTab, { dash, sys, recent, onDraftEvent: triggerDraftEvent, onRefresh: reload }) : null,
          tab === 'accounts' ? h(AccountsTab, { toast, askConfirm }) : null,
          tab === 'drafts' ? h(DraftsTab, { toast, onChanged: reload, askConfirm }) : null,
          tab === 'automation' ? h(AutomationTab, { draftCfg, setDraftCfg, toast }) : null,
          tab === 'sessions' ? h(SessionsHubTab, { mode: dash.mode, toast, askConfirm, onDraftEvent: triggerDraftEvent, onAddGroupWhitelist: addGroupWhitelist }) : null,
          tab === 'persona' ? h(PersonaAssetsTab, { toast, askPrompt, onChanged: reload, draftCfg, setDraftCfg }) : null,
          tab === 'system' ? h(SystemTab) : null,
          dirty
            ? h(
                'div',
                { className: 'dy-savebar' },
                h('span', { className: 'msg' }, '有未保存的配置改动'),
                h('button', { type: 'button', className: 'dy-btn', onClick: () => setDraftCfg(clone(cfg)) }, '撤销'),
                h('button', { type: 'button', className: 'dy-btn primary', onClick: () => saveConfig() }, '保存设置 (Ctrl+S)'),
              )
            : null,
        ),
        h(DialogModal, { dialog, onClose: closeDialog }),
        toastMsg ? h('div', { className: cx('dy-toast', toastMsg.kind), role: 'status' }, toastMsg.text) : null,
      )
    }

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, DouyinPage))
      slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 25, label: () => '抖音分身' }, DouyinIcon))
    }

    exports.apply = apply
    exports.inject = inject
    exports.DouyinPage = DouyinPage
    exports.DouyinIcon = DouyinIcon
    return module.exports
  },
})
