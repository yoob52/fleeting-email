'use strict';
const $ = (id) => document.getElementById(id);
const icon = (name, cls = '') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(key, fallback) { try { const v = localStorage.getItem('fm.' + key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem('fm.' + key, JSON.stringify(value)); } catch {} },
};
const PAGES = { inbox: '收件箱', mailboxes: '我的邮箱', ai: 'AI 接入', users: '用户管理', settings: '偏好设置' };
const TTL_LABELS = { 1: '1 小时 · 短暂验证', 24: '24 小时 · 日常任务', 72: '3 天 · 多步骤流程', permanent: '长期 · 不自动清理' };

let config = { domains: [], default_ttl_hours: 24, max_ttl_hours: 72 };
let me = null, users = [], apiKeys = [], newKey = '', resetUserId = null;
let mailboxes = [];
let currentBoxId = null; // set only while the inbox is filtered to one mailbox
let mailboxPrefix = null;
let settings = { domain: '', ttl: 24, autoRefresh: true, detectOtp: true, ...store.get('settings', {}) };
let messages = [];
let details = {};
let selectedId = null, filter = 'all', bodyTab = 'html', connectTab = 'mcp';
let toastTimer, lastRefresh = 0, refreshing = false, rawCache = {};
let deleteTargetId = null;
let inboxEpoch = 0; // bumped whenever the inbox's account or mailbox scope changes, so stale responses are dropped

class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

async function api(path, { method = 'GET', body, raw = false } = {}) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch('/v1' + path, { method, headers: h, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw && res.ok) return res.text();
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && me && !path.startsWith('/auth/')) { showLogin('登录已失效，请重新登录'); }
  if (!res.ok) throw new ApiError(res.status, data.error?.code || 'error', data.error?.message || res.statusText);
  return data;
}

const currentBox = () => mailboxes.find((b) => b.id === currentBoxId) || null;
const isExpired = (b) => !b || (b.expires_at !== null && Date.parse(b.expires_at) <= Date.now());
const isAdmin = () => me?.role === 'admin';

function forgetBox(id) {
  mailboxes = mailboxes.filter((b) => b.id !== id);
  if (currentBoxId === id) { clearScope(false); setTimeout(() => refreshInbox(false)); return; }
  messages = messages.filter((m) => m.mailbox_id !== id);
  if (selectedId && !messages.some((m) => m.id === selectedId)) selectedId = null;
}

function handleError(err, box) {
  if (err instanceof ApiError && err.code === 'mailbox_not_found' && box) {
    forgetBox(box.id);
    toast('邮箱已到期或被删除');
    renderAll();
    return;
  }
  toast(err instanceof ApiError ? err.message : '网络异常，请稍后重试');
}

function toast(msg) { $('toastText').textContent = msg; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2600); }

async function copyText(value, message = '已复制到剪贴板') {
  if (!value) { toast('没有可复制的内容'); return; }
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(value);
    else {
      const t = document.createElement('textarea'); t.value = value; t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select(); const ok = document.execCommand('copy'); t.remove();
      if (!ok) throw new Error('blocked');
    }
    toast(message);
  } catch { toast('浏览器不允许复制，请手动选择'); }
}
function copyAddress() { const b = currentBox(); if (b) copyText(b.address, '邮箱地址已复制'); else openCreate(); }

function toggleSidebar(open) { $('sidebar').classList.toggle('open', open); $('overlay').classList.toggle('open', open); }

function navigate(page) {
  if (!PAGES[page]) page = 'inbox';
  document.querySelectorAll('.page').forEach((p) => (p.hidden = p.id !== 'page-' + page));
  document.querySelectorAll('[data-nav]').forEach((n) => { n.classList.toggle('active', n.dataset.nav === page); n.setAttribute('aria-current', n.dataset.nav === page ? 'page' : 'false'); });
  $('breadcrumb').textContent = PAGES[page];
  if (page === 'mailboxes') loadBoxes();
  if (page === 'inbox') autoSelectFirst();
  if (page === 'ai') { renderConnection(); loadKeys(); }
  if (page === 'users') { if (!isAdmin()) return navigate('inbox'); loadUsers(); }
  toggleSidebar(false);
  if (location.hash.slice(1) !== page) try { history.replaceState(null, '', '#' + page); } catch {}
  window.scrollTo({ top: 0, behavior: 'instant' });
}

function timeAgo(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  return new Date(iso).toLocaleDateString('zh-CN');
}
const fullTime = (iso) => new Date(iso).toLocaleString('zh-CN', { hour12: false });
const senderOf = (m) => m.from.name || m.from.address || '未知发件人';
const initialOf = (m) => (senderOf(m).trim()[0] || '?').toUpperCase();

function renderAddress() {
  const box = currentBox();
  const live = mailboxes.filter((b) => !isExpired(b)).length;
  $('navBoxes').textContent = mailboxes.length;
  $('boxCard').hidden = !box; $('allCard').hidden = !!box;
  if (box) {
    const [local, domain] = box.address.split('@');
    $('currentAddress').innerHTML = esc(local) + `<span class="domain">@${esc(domain)}</span>`;
  } else {
    $('allSummary').textContent = live ? ` · ${live} 个邮箱 · ${messages.length >= 100 ? '100+' : messages.length} 封邮件` : ' · 还没有邮箱';
    $('allHint').textContent = isAdmin() ? '汇总所有用户邮箱收到的邮件' : '汇总当前账号所有邮箱收到的邮件';
  }
  renderScope();
  updateExpiry();
}

function renderScope() {
  const box = currentBox();
  const key = box ? box.id : 'all';
  if ($('scopeRow').dataset.scope === key) { if ($('boxPicker') && !$('boxPicker').hidden) renderBoxPicker(); return; }
  $('scopeRow').dataset.scope = key;
  $('scopeRow').innerHTML = box
    ? `<span class="scope-chip">${icon('mail')}仅显示 <b class="mono">${esc(box.address.split('@')[0])}</b><button title="清除筛选" aria-label="清除筛选" onclick="clearScope()">${icon('x')}</button></span><button class="link-btn" onclick="clearScope()">清除筛选，查看全部</button>`
    : `<button class="box-select" id="boxPickerButton" aria-haspopup="listbox" aria-expanded="false" onclick="toggleBoxPicker()">${icon('mail')}<span>收件邮箱：<b>全部邮箱</b></span>${icon('down', 'chev')}</button><div class="box-pop" id="boxPicker" hidden><div class="pop-search">${icon('search')}<input id="boxPickerSearch" placeholder="输入邮箱地址筛选…" aria-label="筛选邮箱" oninput="renderBoxPicker()"></div><div id="boxPickerItems" role="listbox"></div></div>`;
  $('mailSearch').placeholder = box ? '搜索发件人或邮件内容' : '搜索发件人、邮件内容或收件邮箱';
}

function toggleBoxPicker(open) {
  const pop = $('boxPicker');
  if (!pop) return;
  open ??= pop.hidden;
  pop.hidden = !open;
  $('boxPickerButton').setAttribute('aria-expanded', String(open));
  if (open) { $('boxPickerSearch').value = ''; renderBoxPicker(); $('boxPickerSearch').focus(); }
}

function renderBoxPicker() {
  const q = $('boxPickerSearch').value.trim().toLowerCase();
  const rows = mailboxes.filter((b) => !isExpired(b) && (!q || b.address.includes(q)));
  const counts = {};
  messages.forEach((m) => (counts[m.mailbox_id] = (counts[m.mailbox_id] || 0) + 1));
  $('boxPickerItems').innerHTML = (q ? '' : `<div class="pop-item active" role="option" aria-selected="true" onclick="toggleBoxPicker(false)">${icon('check')}全部邮箱</div>`) +
    (rows.length
      ? rows.map((b) => `<button class="pop-item" role="option" aria-selected="false" onclick="switchBox('${esc(b.id)}')"><span class="mono">${esc(b.address.split('@')[0])}</span>${b.permanent ? '<em>长期</em>' : ''}<span>${counts[b.id] || 0}</span></button>`).join('')
      : '<div class="pop-empty">没有匹配的邮箱</div>');
}

function clearScope(reload = true) {
  currentBoxId = null; inboxEpoch++;
  messages = []; details = {}; rawCache = {}; selectedId = null; bodyTab = 'html'; lastRefresh = 0;
  if (!reload) return;
  renderAll(); backToList();
  refreshInbox(false);
}

function updateExpiry() {
  const box = currentBox();
  if (!box) { $('liveStatus').textContent = settings.autoRefresh ? '实时收信中' : '自动刷新已关闭'; return; }
  const badge = $('boxCard').querySelector('.address-label .pill');
  if (box.permanent) {
    badge.classList.add('green');
    badge.innerHTML = '<span class="dot" style="width:4px;height:4px"></span>可接收';
    $('expiryTime').textContent = '长期有效 · 不会自动清理';
    $('boxRule').textContent = '长期邮箱需要手动删除';
    $('liveStatus').textContent = settings.autoRefresh ? '实时收信中' : '自动刷新已关闭';
    return;
  }
  $('boxRule').textContent = '地址和邮件到期后自动删除';
  const left = Math.max(0, Math.floor((Date.parse(box.expires_at) - Date.now()) / 1000));
  badge.classList.toggle('green', left > 0);
  badge.innerHTML = '<span class="dot" style="width:4px;height:4px"></span>' + (left > 0 ? '可接收' : '已到期');
  if (left === 0) { $('expiryTime').textContent = '邮箱已到期，请新建邮箱'; $('liveStatus').textContent = '邮箱已到期'; return; }
  const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), s = left % 60;
  $('expiryTime').textContent = (h ? `${h} 小时 ${m} 分` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`) + ' 后自动清理';
  $('liveStatus').textContent = settings.autoRefresh ? '实时收信中' : '自动刷新已关闭';
}

function setFilter(value) {
  filter = value;
  document.querySelectorAll('[data-filter]').forEach((b) => { b.classList.toggle('active', b.dataset.filter === value); b.setAttribute('aria-pressed', String(b.dataset.filter === value)); });
  renderList();
}

function renderList() {
  const unread = messages.filter((m) => !m.read).length;
  $('mailCount').textContent = messages.length; $('allCount').textContent = messages.length;
  $('unreadCount').textContent = unread; $('navUnread').textContent = unread;
  const q = $('mailSearch').value.trim().toLowerCase();
  const box = currentBox();
  const rows = messages.filter((m) => (filter !== 'unread' || !m.read) && (filter !== 'otp' || m.otp) &&
    (!q || [m.from.name, m.from.address, m.subject, m.preview, m.otp || '', box ? '' : m.to].join(' ').toLowerCase().includes(q)));
  const hasBoxes = box || mailboxes.some((b) => !isExpired(b));
  $('mailItems').innerHTML = rows.length
    ? rows.map((m) => `<button class="mail-item ${m.id === selectedId ? 'selected' : ''}" onclick="selectMessage('${esc(m.id)}')" aria-label="${esc(senderOf(m) + '：' + m.subject)}" aria-pressed="${m.id === selectedId}"><div class="mail-meta"><span class="mail-sender">${!m.read ? '<span class="unread-dot"></span>' : ''}${esc(senderOf(m))}</span><span class="mail-time" title="${esc(fullTime(m.received_at))}">${esc(timeAgo(m.received_at))}</span></div><div class="mail-subject">${esc(m.subject || '（无主题）')}</div><div class="mail-preview">${esc(m.preview)}</div><div class="mail-tags">${box ? '' : `<span class="mail-to mono">${icon('mail')}${esc(m.to.split('@')[0])}</span>`}${m.otp && settings.detectOtp ? '<span class="mail-mini-tag">验证码</span>' : ''}</div></button>`).join('')
    : `<div class="empty">${icon(messages.length ? 'search' : 'inbox')}<h3>${messages.length ? '没有找到符合条件的邮件' : box ? '邮箱就绪，静候来信。' : hasBoxes ? '还没有收到邮件' : '先创建一个邮箱'}</h3><p>${messages.length ? '换个关键词或筛选条件试试。' : box ? '复制上方地址去注册，邮件到达后会自动出现在这里。' : hasBoxes ? '任一邮箱收到的邮件都会出现在这里。' : '可以自己填前缀，也可以随机生成。'}</p>${hasBoxes ? '' : '<button class="btn primary" onclick="openCreate()">新建邮箱</button>'}</div>`;
}

async function refreshInbox(manual = true) {
  const box = currentBox(), scope = currentBoxId, epoch = inboxEpoch;
  if ((box && isExpired(box)) || refreshing) { if (manual && box && isExpired(box)) toast('邮箱已到期，请新建一个邮箱'); return; }
  refreshing = true; lastRefresh = Date.now();
  const spinner = $('refreshButton').querySelector('svg');
  spinner.classList.add('loader');
  try {
    const before = new Set(messages.map((m) => m.id));
    const data = await api('/messages?limit=100' + (scope ? '&mailbox_id=' + encodeURIComponent(scope) : ''));
    if (inboxEpoch !== epoch) return;
    messages = data.messages;
    if (selectedId && !messages.some((m) => m.id === selectedId)) { selectedId = null; backToList(); renderDetail(); }
    if (!scope) renderAddress();
    const fresh = messages.filter((m) => !before.has(m.id)).length;
    lastRefresh = Date.now();
    $('listFooter').textContent = '刚刚刷新 · 外部图片与脚本默认不加载';
    if (!autoSelectFirst()) renderList();
    if (manual) toast(fresh ? `收到 ${fresh} 封新邮件` : '已刷新');
    else if (fresh && before.size) toast(`收到 ${fresh} 封新邮件`);
  } catch (err) { if (manual || err.code === 'mailbox_not_found') handleError(err, box); }
  finally { refreshing = false; spinner.classList.remove('loader'); }
}

function autoSelectFirst() {
  const visible = !$('page-inbox').hidden && document.visibilityState === 'visible';
  if (selectedId || !messages[0] || !visible || !window.matchMedia('(min-width: 900px)').matches) return false;
  selectMessage(messages[0].id);
  return true;
}

async function selectMessage(id) {
  selectedId = id; bodyTab = 'html';
  const summary = messages.find((m) => m.id === id);
  if (summary) summary.read = true;
  renderList(); renderDetail();
  $('inboxSplit').classList.add('reading');
  if (details[id]) return;
  const box = currentBox();
  try { details[id] = await api('/messages/' + id); if (selectedId === id) renderDetail(); }
  catch (err) { handleError(err, box); }
}
function backToList() { $('inboxSplit').classList.remove('reading'); }
function setBodyTab(tab) { bodyTab = tab; renderDetail(); if (tab === 'source') loadRaw(); }

async function loadRaw() {
  const id = selectedId; const box = currentBox();
  if (!id || rawCache[id] !== undefined) return;
  try { rawCache[id] = await api(`/messages/${id}/raw`, { raw: true }); if (selectedId === id) renderDetail(); }
  catch (err) { handleError(err, box); }
}

function frameDoc(html) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: cid:; style-src 'unsafe-inline'; font-src data:"><base target="_blank"><style>body{margin:0;padding:12px;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1f2329;word-break:break-word}img{max-width:100%;height:auto}</style></head><body>${html}</body></html>`;
}
function fitFrame(frame) { try { frame.style.height = Math.min(frame.contentDocument.documentElement.scrollHeight + 4, 2400) + 'px'; } catch {} }

function renderDetail() {
  const summary = messages.find((m) => m.id === selectedId);
  if (!summary) {
    $('mailDetail').innerHTML = `<div class="detail-empty"><div class="empty">${icon('mail')}<h3>收件箱里，留一点空白。</h3><p>收到邮件后，在左侧选择一封阅读。</p></div></div>`;
    return;
  }
  const m = details[summary.id];
  const box = currentBox();
  const otp = summary.otp && settings.detectOtp
    ? `<div class="otp-box"><div><div class="tiny muted" style="font-size:9px">识别到的验证码</div><div class="otp-digits mono">${esc(summary.otp)}</div></div><button class="btn" onclick="copyText('${esc(summary.otp)}','验证码已复制')">${icon('copy')}<span class="copy-label">复制</span></button></div>`
    : '';
  let content;
  if (!m) content = '<p class="muted small" style="padding:20px 4px">正在加载邮件…</p>';
  else if (bodyTab === 'html') content = `${otp}${m.html ? '<iframe class="mail-frame" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="邮件正文" onload="fitFrame(this)"></iframe>' : `<div class="message-plain">${esc(m.text || '（邮件没有正文）')}</div>`}`;
  else if (bodyTab === 'text') content = `${otp}<pre class="raw-mail">${esc(m.text || '（邮件没有纯文本内容）')}</pre>`;
  else content = `<pre class="raw-mail">${rawCache[summary.id] === undefined ? '正在加载源码…' : esc(rawCache[summary.id])}</pre>`;
  $('mailDetail').innerHTML = `<div class="detail-toolbar"><button class="icon-btn mobile-back" title="返回邮件列表" aria-label="返回邮件列表" onclick="backToList()">${icon('back')}</button><div class="segment"><button class="${bodyTab === 'html' ? 'active' : ''}" onclick="setBodyTab('html')">邮件正文</button><button class="${bodyTab === 'text' ? 'active' : ''}" onclick="setBodyTab('text')">纯文本</button><button class="${bodyTab === 'source' ? 'active' : ''}" onclick="setBodyTab('source')">源码</button></div><div class="detail-tools"><button class="icon-btn" title="复制邮件正文" aria-label="复制邮件正文" onclick="copyText(details[selectedId]?.text,'邮件正文已复制')">${icon('copy')}</button><button class="icon-btn" title="删除邮件" aria-label="删除邮件" onclick="deleteTargetId = selectedId; $('deleteModal').showModal()">${icon('trash')}</button></div></div><div class="detail-content"><h2 class="detail-subject">${esc(summary.subject || '（无主题）')}</h2><div class="sender-block"><div class="sender-avatar">${esc(initialOf(summary))}</div><div class="sender-info"><div class="sender-name">${esc(summary.from.name || summary.from.address)}${summary.from.name ? `<span>&lt;${esc(summary.from.address)}&gt;</span>` : ''}</div><div class="sender-to">发送至 ${esc(summary.to)}</div></div><div class="sender-date">${esc(fullTime(summary.received_at))}</div></div>${content}</div><div class="mail-bottom"><span>${icon('shield')}外部资源已禁用</span><span>${(summary.size / 1024).toFixed(1)} KB</span></div>`;
  const frame = $('mailDetail').querySelector('.mail-frame');
  if (frame && m) frame.srcdoc = frameDoc(m.html);
}

async function deleteMessage() {
  const box = currentBox(); const id = deleteTargetId;
  deleteTargetId = null;
  $('deleteModal').close();
  if (!id) return;
  try {
    await api('/messages/' + id, { method: 'DELETE' });
    messages = messages.filter((m) => m.id !== id); delete details[id];
    if (selectedId === id) { selectedId = null; backToList(); }
    renderList(); renderDetail(); toast('邮件已删除');
  } catch (err) { handleError(err, box); }
}

function fillDomainSelect(select, value) {
  select.innerHTML = config.domains.map((d) => `<option ${d === value ? 'selected' : ''}>${esc(d)}</option>`).join('');
}
function fillTtlSelect(select, value) {
  const options = [...[...new Set([1, config.default_ttl_hours, 24, 72].filter((h) => h <= config.max_ttl_hours))].sort((a, b) => a - b), 'permanent'];
  select.innerHTML = options.map((h) => `<option value="${h}" ${String(h) === String(value) ? 'selected' : ''}>${TTL_LABELS[h] || h + ' 小时'}</option>`).join('');
}

function openCreate() {
  if (!config.domains.length) { toast('服务还没有配置收信域名'); return; }
  fillDomainSelect($('createDomain'), settings.domain || config.domains[0]);
  fillTtlSelect($('createTtl'), settings.ttl);
  $('createLocal').value = '';
  $('createLocal').placeholder = mailboxPrefix ? `接在 ${mailboxPrefix}. 后面，留空则随机` : '留空则随机生成';
  updateCreatePreview();
  $('createModal').showModal();
}
function updateCreatePreview() {
  const local = $('createLocal').value.trim().toLowerCase();
  $('newAddressPreview').textContent = (mailboxPrefix ? mailboxPrefix + '.' : '') + (local || '随机名') + '@' + $('createDomain').value;
}
const PREFIX_RULE = '前缀只能用小写字母、数字和 . _ -，且首尾为字母或数字';

$('createForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = e.submitter || $('createForm').querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const local = $('createLocal').value.trim();
    const ttl = $('createTtl').value;
    const body = { domain: $('createDomain').value, ...(ttl === 'permanent' ? { permanent: true } : { ttl_hours: Number(ttl) }), ...(local ? { local_part: local } : {}) };
    const box = await api('/mailboxes', { method: 'POST', body });
    mailboxes.unshift(box);
    $('createModal').close();
    switchBox(box.id);
    toast(local ? '邮箱已创建' : '随机邮箱已创建');
  } catch (err) {
    if (err instanceof ApiError && err.code === 'address_taken') toast('这个地址已被占用，换一个前缀试试');
    else if (err instanceof ApiError && err.code === 'invalid_local_part') toast(PREFIX_RULE);
    else handleError(err);
  } finally { submit.disabled = false; }
});

function switchBox(id) {
  if (!mailboxes.some((b) => b.id === id)) return;
  currentBoxId = id; lastRefresh = 0; inboxEpoch++;
  messages = []; details = {}; rawCache = {}; selectedId = null; bodyTab = 'html';
  $('mailSearch').value = '';
  setFilter('all'); renderAddress(); renderList(); renderDetail(); backToList();
  navigate('inbox');
  refreshInbox(false);
}

async function deleteBox(id) {
  const box = mailboxes.find((b) => b.id === id);
  if (!box || !confirm(`删除 ${box.address} 及其全部邮件？`)) return;
  try { await api('/mailboxes/' + id, { method: 'DELETE' }); } catch (err) { if (err.code !== 'mailbox_not_found') { handleError(err, box); return; } }
  forgetBox(id); renderAll(); loadBoxes(); toast('邮箱已删除');
}

let boxStats = {};
async function loadBoxes() {
  try {
    mailboxes = (await api('/mailboxes')).mailboxes;
    boxStats = Object.fromEntries(mailboxes.map((b) => [b.id, b]));
  } catch (err) { if (err.status !== 401) handleError(err); return; }
  if (currentBoxId && !currentBox()) { clearScope(false); renderList(); renderDetail(); }
  renderAddress(); renderBoxes();
}

function renderBoxes() {
  const admin = isAdmin();
  $('boxesTitle').textContent = admin ? '全部邮箱' : '我的邮箱';
  $('boxNotice').textContent = admin ? '管理员可以看到所有用户的邮箱和邮件；「归属」列显示创建者。' : '这里列出当前账号的全部邮箱，包括 AI 用你的 API Key 创建的邮箱。点「只看此邮箱」进入收件箱只看它的邮件，清除筛选后回到全部。';
  $('boxHead').innerHTML = `<tr><th>邮箱地址</th>${admin ? '<th>归属</th>' : ''}<th>来源</th><th>状态</th><th>邮件</th><th>到期时间</th><th></th></tr>`;
  $('statBoxes').innerHTML = mailboxes.filter((b) => !isExpired(b)).length + '<span>个</span>';
  $('statMails').innerHTML = mailboxes.reduce((n, b) => n + (boxStats[b.id]?.message_count || 0), 0) + '<span>封</span>';
  $('statTtl').innerHTML = settings.ttl === 'permanent' ? '长期' : esc(settings.ttl) + '<span>小时</span>';
  $('boxRows').innerHTML = mailboxes.length
    ? mailboxes.map((b) => { const s = boxStats[b.id]; const expired = isExpired(b); return `<tr><td><div class="box-mail">${icon('mail')}<span class="mono">${esc(b.address)}</span>${b.id === currentBoxId ? '<span class="pill blue" style="font-size:8px">当前</span>' : ''}</div></td>${admin ? `<td>${esc(b.owner || '—')}</td>` : ''}<td><span class="pill">${b.source === 'api' ? 'API / AI' : '网页'}</span></td><td><span class="pill ${expired ? '' : 'green'}"><span class="dot" style="width:4px;height:4px"></span>${expired ? '已过期' : '可接收'}</span></td><td>${s ? s.message_count + ' 封' : '—'}</td><td class="muted">${b.permanent ? '<span class="pill blue">长期 · 不自动清理</span>' : esc(fullTime(b.expires_at))}</td><td><div class="box-actions"><button class="btn" onclick="switchBox('${esc(b.id)}')">只看此邮箱${icon('chevron', 'icon')}</button><button class="icon-btn" title="删除邮箱" aria-label="删除邮箱" onclick="deleteBox('${esc(b.id)}')">${icon('trash')}</button></div></td></tr>`; }).join('')
    : `<tr><td colspan="${admin ? 7 : 6}" class="muted" style="text-align:center;padding:28px">还没有邮箱。<button class="btn" onclick="openCreate()">新建邮箱</button></td></tr>`;
}

const apiKey = () => newKey || '<YOUR_API_KEY>';
async function loadKeys() {
  try { apiKeys = (await api('/keys')).keys; } catch (err) { if (err.status !== 401) handleError(err); return; }
  renderKeys();
}
function renderKeys() {
  $('keyList').innerHTML = apiKeys.length
    ? apiKeys.map((k) => `<div class="key-row">${icon('key')}<div class="grow"><strong>${esc(k.name)}</strong><span class="mono tiny muted">${esc(k.prefix)}… · ${k.last_used_at ? '最近使用 ' + esc(timeAgo(k.last_used_at)) : '尚未使用'}</span></div><button class="icon-btn" title="吊销 API Key" aria-label="吊销 API Key" onclick="revokeKey('${esc(k.id)}')">${icon('trash')}</button></div>`).join('')
    : '<div class="muted tiny" style="margin-bottom:8px">还没有 API Key，生成一个交给你的 Agent。</div>';
}
async function createKey() {
  try {
    const k = await api('/keys', { method: 'POST', body: { name: $('keyName').value } });
    newKey = k.key; $('keyName').value = '';
    $('newKeyValue').textContent = k.key; $('keyModal').showModal();
    renderConnection(); loadKeys();
  } catch (err) { handleError(err); }
}
async function revokeKey(id) {
  const k = apiKeys.find((x) => x.id === id);
  if (!k || !confirm(`吊销「${k.name}」？使用它的 Agent 将立即失去访问权限。`)) return;
  try { await api('/keys/' + id, { method: 'DELETE' }); if (newKey.startsWith(k.prefix)) { newKey = ''; renderConnection(); } toast('API Key 已吊销'); loadKeys(); } catch (err) { handleError(err); }
}

async function loadUsers() {
  if (!isAdmin()) return;
  try { users = (await api('/admin/users')).users; } catch (err) { handleError(err); return; }
  renderUsers();
}
function renderUsers() {
  $('navUserCount').textContent = users.length;
  $('statUsers').innerHTML = users.length + '<span>人</span>';
  $('statDisabled').innerHTML = users.filter((u) => u.disabled).length + '<span>人</span>';
  $('statUserBoxes').innerHTML = users.reduce((n, u) => n + u.mailbox_count, 0) + '<span>个</span>';
  $('userRows').innerHTML = users.length
    ? users.map((u) => `<tr><td><div class="box-mail">${icon('users')}<strong>${esc(u.username)}</strong></div></td><td><span class="pill ${u.disabled ? '' : 'green'}"><span class="dot" style="width:4px;height:4px"></span>${u.disabled ? '已停用' : '正常'}</span></td><td>${u.mailbox_count} 个</td><td>${u.key_count} 个</td><td class="muted">${u.last_login_at ? esc(fullTime(u.last_login_at)) : '从未登录'}</td><td><div class="box-actions"><button class="btn" onclick="openReset('${esc(u.id)}')">重置密码</button><button class="btn" onclick="toggleUser('${esc(u.id)}')">${u.disabled ? '启用' : '停用'}</button><button class="icon-btn" title="删除用户" aria-label="删除用户" onclick="removeUser('${esc(u.id)}')">${icon('trash')}</button></div></td></tr>`).join('')
    : '<tr><td colspan="6" class="muted" style="text-align:center;padding:28px">还没有用户，在右侧创建第一个。</td></tr>';
}
$('userForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const u = await api('/admin/users', { method: 'POST', body: { username: $('newUsername').value, password: $('newPassword').value } });
    $('userForm').reset(); toast(`用户 ${u.username} 已创建`); loadUsers();
  } catch (err) { handleError(err); }
});
function openReset(id) { const u = users.find((x) => x.id === id); if (!u) return; resetUserId = id; $('resetTitle').textContent = `重置 ${u.username} 的密码`; $('resetPassword').value = ''; $('resetModal').showModal(); }
$('resetForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/admin/users/' + resetUserId, { method: 'PATCH', body: { password: $('resetPassword').value } }); $('resetModal').close(); toast('密码已重置'); } catch (err) { handleError(err); }
});
async function toggleUser(id) {
  const u = users.find((x) => x.id === id); if (!u) return;
  try { await api('/admin/users/' + id, { method: 'PATCH', body: { disabled: !u.disabled } }); toast(u.disabled ? '用户已启用' : '用户已停用，其会话和 API Key 立即失效'); loadUsers(); } catch (err) { handleError(err); }
}
async function removeUser(id) {
  const u = users.find((x) => x.id === id);
  if (!u || !confirm(`删除用户 ${u.username}？其邮箱、邮件和 API Key 会一并删除。`)) return;
  try { await api('/admin/users/' + id, { method: 'DELETE' }); toast('用户已删除'); loadUsers(); loadBoxes(); } catch (err) { handleError(err); }
}

$('passwordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/auth/password', { method: 'POST', body: { current_password: $('curPassword').value, new_password: $('nextPassword').value } }); $('passwordForm').reset(); toast('密码已修改'); } catch (err) { handleError(err); }
});

function showLogin(message = '') {
  me = null; mailboxes = []; messages = []; details = {}; rawCache = {}; selectedId = null; newKey = '';
  $('newKeyValue').textContent = ''; document.querySelectorAll('dialog[open]').forEach((d) => d.close()); backToList();
  $('appView').hidden = true; $('loginView').hidden = false;
  $('loginError').textContent = message; $('loginUser').focus();
}
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = $('loginForm').querySelector('[type=submit]');
  submit.disabled = true; $('loginError').textContent = '';
  try {
    const { user } = await api('/auth/login', { method: 'POST', body: { username: $('loginUser').value, password: $('loginPass').value } });
    $('loginPass').value = '';
    enterApp(user);
  } catch (err) { $('loginError').textContent = err instanceof ApiError ? err.message : '网络异常，请稍后重试'; } finally { submit.disabled = false; }
});
async function logout() {
  try { await api('/auth/logout', { method: 'POST' }); } catch (err) { if (err.status !== 401) { toast('退出失败，请检查网络后重试'); return; } }
  showLogin();
}
function enterApp(user) {
  me = user;
  if (store.get('user', null) !== user.id) store.set('user', user.id);
  currentBoxId = null; messages = []; details = {}; selectedId = null; inboxEpoch++;
  $('loginView').hidden = true; $('appView').hidden = false;
  $('profileAvatar').textContent = (user.username[0] || '?').toUpperCase();
  $('profileName').innerHTML = esc(user.username) + (isAdmin() ? '<span class="pill blue role-pill">管理员</span>' : '');
  $('profileHint').textContent = isAdmin() ? '可查看全部邮箱与邮件' : '只能看到自己的邮箱';
  $('navUsers').hidden = !isAdmin();
  $('adminPasswordNote').hidden = !isAdmin(); $('passwordFields').hidden = isAdmin();
  document.querySelector('[data-nav="mailboxes"]').lastChild.previousSibling.textContent = isAdmin() ? '全部邮箱' : '我的邮箱';
  PAGES.mailboxes = isAdmin() ? '全部邮箱' : '我的邮箱';
  mailboxPrefix = null;
  renderSettings(); renderAll(); renderConnection(); renderKeys();
  api('/settings').then((r) => { if (me === user) { mailboxPrefix = r.mailbox_prefix; renderSettings(); } }).catch(() => {});
  let page = location.hash.slice(1) || 'inbox';
  if (page === 'users' && !isAdmin()) page = 'inbox';
  navigate(page);
  loadBoxes().then(() => refreshInbox(false));
  loadKeys(); loadUsers();
}

function connectionCode() {
  const origin = location.origin;
  if (connectTab === 'mcp') return JSON.stringify({ mcpServers: { 'fleeting-mail': { url: origin + '/mcp', headers: { Authorization: 'Bearer ' + apiKey() } } } }, null, 2);
  return `# 1. 创建邮箱\ncurl -X POST ${origin}/v1/mailboxes \\\n  -H "Authorization: Bearer ${apiKey()}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"domain":"${config.domains[0] || 'example.com'}","ttl_hours":${config.default_ttl_hours}}'\n\n# 2. 等待新邮件（最长 60 秒，替换为返回的 id）\ncurl -X POST ${origin}/v1/mailboxes/MAILBOX_ID/wait \\\n  -H "Authorization: Bearer ${apiKey()}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"timeout_seconds":60}'\n\n# 3. 读取邮件\ncurl ${origin}/v1/messages/MESSAGE_ID \\\n  -H "Authorization: Bearer ${apiKey()}"`;
}
function highlightJSON(str) { return esc(str).replace(/(&quot;.*?&quot;)(\s*:)?/g, (match, s, key) => `<span class="${key ? 'key' : 'val'}">${s}</span>${key || ''}`); }
function renderConnection() {
  $('endpoint').value = location.origin + (connectTab === 'mcp' ? '/mcp' : '/v1');
  $('codeFilename').textContent = connectTab === 'mcp' ? 'mcp.json' : 'Terminal · cURL';
  $('connectionCode').innerHTML = connectTab === 'mcp' ? highlightJSON(connectionCode()) : esc(connectionCode());
  $('connectionHint').textContent = connectTab === 'mcp'
    ? '将配置放入支持远程 MCP（Streamable HTTP）的客户端，Agent 即可使用 create_mailbox、wait_for_message 等工具。'
    : '所有接口都使用 Authorization: Bearer <API Key>；返回 JSON。';
  document.querySelectorAll('[data-connect]').forEach((b) => b.classList.toggle('active', b.dataset.connect === connectTab));
}
function setConnect(type) { connectTab = type; renderConnection(); }

function toggleSetting(el) { el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true'); }
function toggleTheme(force) {
  const dark = typeof force === 'boolean' ? force : !document.body.classList.contains('dark');
  document.body.classList.toggle('dark', dark); $('darkMode').setAttribute('aria-checked', String(dark)); store.set('dark', dark);
}
function renderSettings() {
  fillDomainSelect($('defaultDomain'), settings.domain || config.domains[0]);
  fillTtlSelect($('defaultTtl'), settings.ttl);
  $('fixedPrefix').value = mailboxPrefix || '';
  $('autoRefresh').setAttribute('aria-checked', String(settings.autoRefresh));
  $('detectOtp').setAttribute('aria-checked', String(settings.detectOtp));
}
async function saveSettings() {
  const prefix = $('fixedPrefix').value.trim().toLowerCase();
  if (prefix !== (mailboxPrefix || '')) {
    try { mailboxPrefix = (await api('/settings', { method: 'PUT', body: { mailbox_prefix: prefix || null } })).mailbox_prefix; }
    catch (err) { if (err instanceof ApiError && err.code === 'invalid_mailbox_prefix') toast(PREFIX_RULE); else handleError(err); return; }
    $('fixedPrefix').value = mailboxPrefix || '';
  }
  settings = { domain: $('defaultDomain').value, ttl: $('defaultTtl').value === 'permanent' ? 'permanent' : Number($('defaultTtl').value), autoRefresh: $('autoRefresh').getAttribute('aria-checked') === 'true', detectOtp: $('detectOtp').getAttribute('aria-checked') === 'true' };
  store.set('settings', settings); renderList(); renderDetail(); updateExpiry(); toast('偏好已保存');
}

function renderAll() { renderAddress(); renderList(); renderDetail(); }

async function boot() {
  toggleTheme(store.get('dark', window.matchMedia('(prefers-color-scheme: dark)').matches));
  try {
    config = await api('/config');
    $('statusBadge').innerHTML = '<span class="dot"></span>' + (config.domains.length ? '服务正常' : '未配置域名');
  } catch { $('statusBadge').innerHTML = '<span class="dot"></span>服务不可用'; }
  if (!config.domains.includes(settings.domain)) settings.domain = config.domains[0] || '';
  if (settings.ttl !== 'permanent' && !(settings.ttl <= config.max_ttl_hours)) settings.ttl = config.default_ttl_hours;
  try { enterApp((await api('/auth/me')).user); } catch { showLogin(); }
}

window.addEventListener('hashchange', () => { if (me) navigate(location.hash.slice(1) || 'inbox'); });
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && !document.querySelector('dialog[open]')) { e.preventDefault(); navigate('inbox'); backToList(); $('mailSearch').focus(); }
  if (e.key === 'Escape') { toggleSidebar(false); toggleBoxPicker(false); }
});
document.addEventListener('click', (e) => { if ($('boxPicker') && !$('boxPicker').hidden && !e.target.closest('#boxPicker, #boxPickerButton')) toggleBoxPicker(false); });
document.querySelectorAll('dialog').forEach((d) => d.addEventListener('click', (e) => { const r = d.getBoundingClientRect(); if (e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) d.close(); }));
setInterval(() => {
  updateExpiry();
  const box = currentBox();
  if (box && isExpired(box) && messages.length) { messages = []; selectedId = null; renderList(); renderDetail(); }
  if (me && settings.autoRefresh && !document.hidden && Date.now() - lastRefresh > 10000) refreshInbox(false);
}, 1000);
boot();
