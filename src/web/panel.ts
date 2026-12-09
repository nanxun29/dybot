/**
 * 管理面板（单文件 HTML，零构建、零依赖）。
 *
 * 设计约束：
 * - 所有数据都来自 `/api/douyin/*`，页面上**不编造任何状态**；
 * - 拉不到就显示"不可用 + 原因"，不留空白也不假装正常；
 * - 管理员令牌存在 sessionStorage，透传到 `x-dybo-token`。
 */
export function renderConsole(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>抖音分身 · 控制台</title>
<style>
  :root { color-scheme: light dark; --bg:#0f1115; --fg:#e8eaed; --muted:#9aa0a6; --line:#2a2f3a; --accent:#4c8dff; --danger:#ff5c5c; --ok:#3ecf8e; }
  @media (prefers-color-scheme: light) { :root { --bg:#fafafa; --fg:#1a1a1a; --muted:#5f6368; --line:#e0e0e0; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif; background:var(--bg); color:var(--fg); }
  header { padding:14px 20px; border-bottom:1px solid var(--line); display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  h1 { font-size:15px; margin:0; font-weight:600; }
  nav { display:flex; gap:6px; flex-wrap:wrap; padding:10px 20px; border-bottom:1px solid var(--line); }
  nav button { background:transparent; color:var(--muted); border:1px solid var(--line); padding:5px 11px; border-radius:8px; cursor:pointer; font-size:13px; }
  nav button[aria-selected="true"] { color:var(--fg); border-color:var(--accent); }
  main { padding:18px 20px 48px; max-width:1150px; }
  section[hidden] { display:none; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px; }
  .card { border:1px solid var(--line); border-radius:10px; padding:10px 12px; }
  .card b { display:block; font-size:20px; }
  .muted { color:var(--muted); }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th,td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  code { font-size:12px; background:rgba(127,127,127,.14); padding:1px 4px; border-radius:4px; }
  input,textarea,select { width:100%; background:transparent; color:var(--fg); border:1px solid var(--line); border-radius:8px; padding:7px; font:inherit; }
  button.primary { background:var(--accent); color:#fff; border:none; padding:7px 13px; border-radius:8px; cursor:pointer; }
  button.danger { background:var(--danger); color:#fff; border:none; padding:4px 9px; border-radius:6px; cursor:pointer; font-size:12px; }
  button.ghost { background:transparent; color:var(--fg); border:1px solid var(--line); padding:4px 9px; border-radius:6px; cursor:pointer; font-size:12px; }
  .row { display:flex; gap:8px; align-items:center; margin:8px 0; flex-wrap:wrap; }
  pre { white-space:pre-wrap; word-break:break-all; }
  .tag { font-size:12px; padding:1px 7px; border-radius:99px; border:1px solid var(--line); }
  .tag.ok { color:var(--ok); border-color:var(--ok); }
  .tag.bad { color:var(--danger); border-color:var(--danger); }
  h3 { font-size:14px; margin:20px 0 8px; }
</style></head>
<body>
<header>
  <h1>抖音分身 · 控制台</h1>
  <span id="mode" class="muted">加载中…</span>
  <span id="stopTag" class="tag" hidden>已急停</span>
  <span style="flex:1"></span>
  <input id="token" placeholder="管理员令牌（可选）" style="width:190px">
  <button class="ghost" id="saveToken">保存令牌</button>
  <button class="danger" id="stop">急停</button>
</header>
<nav id="tabs">
  <button data-tab="dash" aria-selected="true">总览</button>
  <button data-tab="settings">自动化设置</button>
  <button data-tab="inbox">收件箱</button>
  <button data-tab="drafts">待审核草稿</button>
  <button data-tab="contacts">联系人</button>
  <button data-tab="groups">群聊</button>
  <button data-tab="works">作品监控</button>
  <button data-tab="videos">视频库</button>
  <button data-tab="persona">人格</button>
  <button data-tab="memory">记忆</button>
  <button data-tab="system">系统</button>
  <button data-tab="caps">能力清单</button>
</nav>
<main>
  <section id="tab-dash">
    <div class="grid" id="dashCards"></div>
    <h3>账号与通道</h3>
    <div id="dashAccounts" class="muted">—</div>
    <h3>最近事件</h3>
    <table><thead><tr><th>时间</th><th>类型</th><th>接收</th><th>状态</th><th>原因</th></tr></thead><tbody id="dashEvents"></tbody></table>
  </section>

  <section id="tab-settings" hidden>
    <p class="muted">直接编辑 JSON。保存前走服务端同一套校验；非法配置会被拒绝并保留旧配置。
      <b>触发条件</b>在 <code>features.triggers.{ownerWorks|otherWorks}</code>，两套矩阵互相独立。</p>
    <textarea id="cfg" rows="24" spellcheck="false"></textarea>
    <div class="row"><button class="primary" id="saveCfg">保存配置</button><span id="cfgMsg" class="muted"></span></div>
  </section>

  <section id="tab-inbox" hidden>
    <div class="row"><label class="muted">条数</label><input id="inboxLimit" type="number" value="20" style="width:90px"><button class="primary" id="loadInbox">刷新</button></div>
    <div id="inboxList"></div>
  </section>

  <section id="tab-drafts" hidden>
    <div class="row"><label class="muted">状态</label>
      <select id="draftStatus" style="width:140px"><option value="pending">待审核</option><option value="approved">已批准</option><option value="rejected">已拒绝</option></select>
      <button class="primary" id="loadDrafts">刷新</button></div>
    <div id="draftList"></div>
  </section>

  <section id="tab-contacts" hidden>
    <div class="row"><button class="primary" id="loadContacts">刷新</button><span class="muted">事实来自对话抽取；私信记忆不会出现在群聊/评论</span></div>
    <table><thead><tr><th>UID</th><th>关系</th><th>互动</th><th>记忆</th><th>摘要</th><th>最后出现</th></tr></thead><tbody id="contactRows"></tbody></table>
  </section>

  <section id="tab-groups" hidden>
    <div class="row"><button class="primary" id="loadGroups">刷新</button></div>
    <table><thead><tr><th>群 ID</th><th>成员数</th><th>更新时间</th><th>独立配置</th><th></th></tr></thead><tbody id="groupRows"></tbody></table>
    <div id="groupDetail"></div>
  </section>

  <section id="tab-works" hidden>
    <div class="row"><button class="primary" id="loadWorks">刷新</button><span id="workMeta" class="muted"></span></div>
    <table><thead><tr><th>作品</th><th>备注</th><th>监控</th><th>评论事件</th><th>缓存</th><th></th></tr></thead><tbody id="workRows"></tbody></table>
  </section>

  <section id="tab-videos" hidden>
    <div class="row"><button class="primary" id="loadVideos">刷新</button><span class="muted">缓存按 workId + 媒体版本 + 模型版本 命中</span></div>
    <table><thead><tr><th>作品</th><th>模型</th><th>摘要</th><th>帧</th><th>时间</th><th></th></tr></thead><tbody id="videoRows"></tbody></table>
  </section>

  <section id="tab-persona" hidden>
    <div class="row"><label>名字</label><input id="pName" placeholder="小汐"></div>
    <div class="row"><label>身份</label><input id="pIdentity" placeholder="抖音上的 AI 分身"></div>
    <div class="row"><label>性格</label><input id="pTraits" placeholder="话少, 爱反问"></div>
    <div class="row"><label>表达风格</label><input id="pStyle" placeholder="短句，偶尔吐槽"></div>
    <div class="row"><button class="primary" id="savePersona">保存为新版本</button><span id="pMsg" class="muted"></span></div>
    <h3>当前 Prompt</h3><pre id="pPrompt" class="muted">—</pre>
  </section>

  <section id="tab-memory" hidden>
    <div class="row"><label>scope</label><input id="mScope" placeholder="dm:9009"><label>查询</label><input id="mQuery" placeholder="留空=列表"><button class="primary" id="loadMem">查询</button></div>
    <table><thead><tr><th>scope</th><th>类型</th><th>内容</th><th>重要性</th><th></th></tr></thead><tbody id="memRows"></tbody></table>
  </section>

  <section id="tab-system" hidden>
    <div class="row"><button class="primary" id="loadSystem">刷新</button></div>
    <pre id="systemBox" class="muted">—</pre>
  </section>

  <section id="tab-caps" hidden>
    <table><thead><tr><th>能力</th><th>状态</th><th>原因/限制</th><th>源码</th></tr></thead><tbody id="capRows"></tbody></table>
  </section>
</main>
<script>
const TOKEN_KEY = 'dybo_token';
const tokenInput = document.getElementById('token');
tokenInput.value = sessionStorage.getItem(TOKEN_KEY) || '';
document.getElementById('saveToken').onclick = () => {
  sessionStorage.setItem(TOKEN_KEY, tokenInput.value.trim());
  alert('已保存到本标签页');
};

const api = (p, opt = {}) => {
  const headers = Object.assign({}, opt.headers || {});
  const t = sessionStorage.getItem(TOKEN_KEY);
  if (t) headers['x-dybo-token'] = t;
  return fetch('/api/douyin' + p, Object.assign({}, opt, { headers })).then(async (r) => {
    const text = await r.text();
    let body; try { body = text ? JSON.parse(text) : null } catch { body = text }
    if (!r.ok) throw new Error((body && (body.error || (body.errors && body.errors[0] && body.errors[0].message))) || ('HTTP ' + r.status));
    return body;
  });
};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmt = (t) => (t ? new Date(t).toLocaleString() : '—');
const err = (id, e) => { $(id).innerHTML = '<p class="tag bad">' + esc(e.message) + '</p>'; };

document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#tabs button').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
  document.querySelectorAll('main section').forEach((s) => { s.hidden = s.id !== 'tab-' + b.dataset.tab });
  const t = b.dataset.tab;
  ({ settings: loadConfig, inbox: loadInbox, drafts: loadDrafts, contacts: loadContacts,
     groups: loadGroups, works: loadWorks, videos: loadVideos, persona: loadPersona,
     system: loadSystem, caps: loadCaps, dash: loadDash }[t] || (() => {}))();
}));

async function loadDash() {
  try {
    const d = await api('/dashboard');
    $('mode').textContent = '模式：' + d.mode;
    $('stopTag').hidden = !d.emergencyStop;
    $('stopTag').className = 'tag bad';
    const cards = [
      ['24h 事件', d.events24h], ['24h 忽略', d.ignored24h], ['待处理任务', d.tasksQueued],
      ['24h 发送', d.sends24h], ['24h 失败/未定', d.failedSends24h],
      ['记忆条数', d.memoryItems], ['人格版本', 'v' + d.personaVersion]
    ];
    $('dashCards').innerHTML = cards.map(([k, v]) => '<div class="card"><span class="muted">' + esc(k) + '</span><b>' + esc(v) + '</b></div>').join('');
    const sys = await api('/system');
    $('dashAccounts').innerHTML = 'Owner <code>' + esc(sys.accounts.owner.uid || '未配置') + '</code>（只读，profile=' + esc(sys.accounts.owner.profile) + '） · '
      + 'Avatar <code>' + esc(sys.accounts.avatar.uid || '未配置') + '</code>（profile=' + esc(sys.accounts.avatar.profile) + '） · '
      + '部署模式 <code>' + esc(sys.channel.deployMode) + '</code> · '
      + '非公开接口 ' + (sys.channel.unofficialApi.enabled ? '<span class="tag bad">已开启</span>' : '<span class="tag ok">关闭</span>')
      + (sys.adminProtected ? '' : ' · <span class="tag bad">控制台未设管理员令牌</span>');
    const inbox = await api('/inbox?limit=10');
    $('dashEvents').innerHTML = inbox.items.map((e) => {
      const last = (e.audit && e.audit[e.audit.length - 1]) || {};
      return '<tr><td>' + fmt(e.at) + '</td><td>' + esc(e.type) + '</td><td>' + esc(e.received_by) +
        '</td><td>' + esc(e.status) + '</td><td><code>' + esc(last.reason || last.decision || '') + '</code></td></tr>';
    }).join('') || '<tr><td colspan="5" class="muted">还没有事件</td></tr>';
  } catch (e) { $('mode').textContent = '加载失败：' + e.message; }
}

async function loadConfig() {
  try { $('cfg').value = JSON.stringify(await api('/config'), null, 2); $('cfgMsg').textContent = ''; }
  catch (e) { $('cfgMsg').textContent = e.message; }
}
$('saveCfg').onclick = async () => {
  try {
    const body = JSON.parse($('cfg').value);
    const r = await api('/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    $('cfgMsg').textContent = '已保存' + (r.warnings && r.warnings.length ? '（' + r.warnings.length + ' 条告警）' : '') + ' · 已即时生效';
  } catch (e) { $('cfgMsg').textContent = '保存失败：' + e.message; }
};

async function loadInbox() {
  try {
    const d = await api('/inbox?limit=' + Number($('inboxLimit').value || 20));
    $('inboxList').innerHTML = d.items.map((e) => {
      const audit = (e.audit || []).map((a) => '<div><code>' + esc(a.stage) + ' · ' + esc(a.decision) + (a.reason ? ' · ' + esc(a.reason) : '') + '</code></div>').join('');
      return '<div class="card" style="margin:10px 0"><div><b style="display:inline;font-size:14px">' + esc(e.type) + '</b> <span class="muted">' +
        fmt(e.at) + ' · 接收=' + esc(e.received_by) + ' · 状态=' + esc(e.status) + ' · 可信度=' + esc(e.confidence) + '</span></div>' +
        (e.comment_id ? '<div class="muted">评论 <code>' + esc(e.comment_id) + '</code> 作品 <code>' + esc(e.work_id) + '</code></div>' : '') + audit + '</div>';
    }).join('') || '<p class="muted">空</p>';
  } catch (e) { err('inboxList', e); }
}
$('loadInbox').onclick = loadInbox;

async function loadDrafts() {
  try {
    const d = await api('/drafts?status=' + $('draftStatus').value);
    $('draftList').innerHTML = d.items.map((x) => {
      let target = {}; try { target = JSON.parse(x.target_json || '{}') } catch {}
      return '<div class="card" style="margin:10px 0"><div class="muted">目标 <code>' + esc(target.kind) + '</code> ' +
        esc(target.conversationId || target.groupId || (target.workId + '/' + target.commentId) || '') + ' · ' + fmt(x.created_at) +
        (x.edited ? ' · 已人工编辑' : '') + '</div>' +
        '<textarea data-draft="' + esc(x.id) + '" rows="3">' + esc(x.content) + '</textarea>' +
        '<div class="row"><button class="ghost" data-act="edit" data-id="' + esc(x.id) + '">保存编辑</button>' +
        '<button class="primary" data-act="approve" data-id="' + esc(x.id) + '">批准并发送</button>' +
        '<button class="danger" data-act="reject" data-id="' + esc(x.id) + '">拒绝</button></div></div>';
    }).join('') || '<p class="muted">没有待处理草稿</p>';
    $('draftList').querySelectorAll('button[data-act]').forEach((b) => b.onclick = async () => {
      const id = b.dataset.id;
      const act = b.dataset.act;
      const ta = document.querySelector('textarea[data-draft="' + id + '"]');
      try {
        await api('/drafts', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(act === 'edit' ? { id, action: 'edit', content: ta.value } : { id, action: act }) });
        loadDrafts();
      } catch (e) { alert(e.message); }
    });
  } catch (e) { err('draftList', e); }
}
$('loadDrafts').onclick = loadDrafts;

async function loadContacts() {
  try {
    const d = await api('/contacts');
    $('contactRows').innerHTML = d.items.map((c) => '<tr><td><code>' + esc(c.uid) + '</code></td><td>' + esc(c.relation || '—') +
      '</td><td>' + esc(c.events) + '</td><td>' + esc(c.memories) + '</td><td>' + esc(c.summary || (c.facts || []).join('；') || '—') +
      '</td><td>' + fmt(c.last_seen) + '</td></tr>').join('') || '<tr><td colspan="6" class="muted">还没有联系人</td></tr>';
  } catch (e) { err('contactRows', e); }
}
$('loadContacts').onclick = loadContacts;

async function loadGroups() {
  try {
    const d = await api('/groups');
    $('groupRows').innerHTML = d.items.map((g) => '<tr><td><code>' + esc(g.groupId) + '</code></td><td>' + esc(g.members) +
      '</td><td>' + fmt(g.updatedAt) + '</td><td>' + (g.configured ? '<span class="tag ok">已配置</span>' : '<span class="muted">继承全局</span>') +
      '</td><td><button class="ghost" data-gid="' + esc(g.groupId) + '">成员</button></td></tr>').join('') || '<tr><td colspan="5" class="muted">还没有群数据（需要先收到群消息）</td></tr>';
    $('groupRows').querySelectorAll('button[data-gid]').forEach((b) => b.onclick = async () => {
      try {
        const m = await api('/groups/members?groupId=' + encodeURIComponent(b.dataset.gid));
        $('groupDetail').innerHTML = '<h3>成员 · ' + esc(b.dataset.gid) + '</h3><table><tbody>' +
          m.items.map((x) => '<tr><td><code>' + esc(x.uid) + '</code></td><td>' + esc(x.name || '—') + '</td><td>' + esc(x.role || '') + '</td></tr>').join('') + '</tbody></table>';
      } catch (e) { err('groupDetail', e); }
    });
  } catch (e) { err('groupRows', e); }
}
$('loadGroups').onclick = loadGroups;

async function loadWorks() {
  try {
    const d = await api('/works');
    $('workMeta').textContent = '触发方式=' + d.trigger + ' · 范围=' + d.scope;
    $('workRows').innerHTML = d.items.map((w) => '<tr><td><code>' + esc(w.workId) + '</code></td><td>' + esc(w.note || '—') +
      '</td><td>' + (w.monitorEnabled ? '<span class="tag ok">监控中</span>' : '<span class="tag">已暂停</span>') +
      '</td><td>' + esc(w.comments) + '</td><td>' + (w.cachedAt ? fmt(w.cachedAt) + '（' + esc(w.cacheVersions) + ' 版）' : '—') +
      '</td><td><button class="danger" data-clear="' + esc(w.workId) + '">清缓存</button></td></tr>').join('') || '<tr><td colspan="6" class="muted">配置里还没有作品</td></tr>';
    $('workRows').querySelectorAll('button[data-clear]').forEach((b) => b.onclick = async () => {
      await api('/videos?workId=' + encodeURIComponent(b.dataset.clear), { method: 'DELETE' });
      loadWorks();
    });
  } catch (e) { err('workRows', e); }
}
$('loadWorks').onclick = loadWorks;

async function loadVideos() {
  try {
    const d = await api('/videos');
    $('videoRows').innerHTML = d.items.map((v) => '<tr><td><code>' + esc(v.workId) + '</code></td><td>' + esc(v.modelVersion) +
      '</td><td>' + esc((v.summary || '').slice(0, 90) || '—') + '</td><td>' + esc((v.frames || []).length) + '</td><td>' + fmt(v.createdAt) +
      '</td><td><button class="danger" data-clear="' + esc(v.workId) + '">删除</button></td></tr>').join('') || '<tr><td colspan="6" class="muted">还没有分析过的作品</td></tr>';
    $('videoRows').querySelectorAll('button[data-clear]').forEach((b) => b.onclick = async () => {
      await api('/videos?workId=' + encodeURIComponent(b.dataset.clear), { method: 'DELETE' }); loadVideos();
    });
  } catch (e) { err('videoRows', e); }
}
$('loadVideos').onclick = loadVideos;

async function loadPersona() {
  try {
    const d = await api('/persona');
    $('pPrompt').textContent = d.prompt || '（尚未配置人格）';
    if (d.active) { $('pName').value = d.active.name; $('pIdentity').value = d.active.identity; $('pTraits').value = (d.active.traits||[]).join(', '); $('pStyle').value = d.active.style || ''; }
  } catch (e) { $('pPrompt').textContent = e.message; }
}
$('savePersona').onclick = async () => {
  try {
    const r = await api('/persona', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      name: $('pName').value, identity: $('pIdentity').value, style: $('pStyle').value,
      traits: $('pTraits').value.split(',').map((s) => s.trim()).filter(Boolean)
    })});
    $('pMsg').textContent = '已保存 v' + r.version;
    loadPersona();
  } catch (e) { $('pMsg').textContent = '失败：' + e.message; }
};

async function loadMem() {
  try {
    const scope = $('mScope').value.trim(), q = $('mQuery').value.trim();
    const qs = new URLSearchParams(); if (scope) qs.set('scope', scope); if (q) qs.set('q', q);
    const d = await api('/memory?' + qs.toString());
    $('memRows').innerHTML = d.items.map((m) => '<tr><td><code>' + esc(m.scope) + '</code></td><td>' + esc(m.kind) +
      '</td><td>' + esc(m.text) + '</td><td>' + Number(m.importance).toFixed(2) +
      '</td><td><button class="danger" data-id="' + esc(m.id) + '">删除</button></td></tr>').join('') || '<tr><td colspan="5" class="muted">空</td></tr>';
    $('memRows').querySelectorAll('button[data-id]').forEach((b) => b.onclick = async () => {
      await api('/memory?id=' + encodeURIComponent(b.dataset.id), { method: 'DELETE' }); loadMem();
    });
  } catch (e) { err('memRows', e); }
}
$('loadMem').onclick = loadMem;

async function loadSystem() {
  try { $('systemBox').textContent = JSON.stringify(await api('/system'), null, 2); }
  catch (e) { $('systemBox').textContent = e.message; }
}
$('loadSystem').onclick = loadSystem;

async function loadCaps() {
  try {
    const d = await api('/capabilities');
    $('capRows').innerHTML = d.items.map((c) => '<tr><td><code>' + esc(c.id) + '</code></td><td>' + esc(c.support) +
      '</td><td class="muted">' + esc(c.reason || '') + '</td><td class="muted"><code>' + esc(c.source || '') + '</code></td></tr>').join('');
  } catch (e) { err('capRows', e); }
}

$('stop').onclick = async () => {
  const on = $('stopTag').hidden;
  if (!confirm(on ? '确认急停？将阻止所有未发送的回复。' : '解除急停？')) return;
  try { await api('/emergency-stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on }) }); loadDash(); }
  catch (e) { alert(e.message); }
};

loadDash();
</script>
</body></html>`
}
