'use strict';
const $ = (id) => document.getElementById(id);
const icon = (name, cls = '') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(key, fallback) { try { const v = localStorage.getItem('fm.' + key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem('fm.' + key, JSON.stringify(value)); } catch {} },
};
const PAGES = { inbox: '收件箱', mailboxes: '我的邮箱', ai: 'AI 接入', settings: '偏好设置' };
const TTL_LABELS = { 1: '1 小时 · 短暂验证', 24: '24 小时 · 日常任务', 72: '3 天 · 多步骤流程' };

let config = { domains: [], default_ttl_hours: 24, max_ttl_hours: 72, password_required: false };
let mailboxes = store.get('mailboxes', []);
let currentBoxId = store.get('current', null);
let settings = { domain: '', ttl: 24, autoRefresh: true, detectOtp: true, ...store.get('settings', {}) };
let messages = [];
let details = {};
let selectedId = null, filter = 'all', bodyTab = 'html', connectTab = 'mcp';
let toastTimer, lastRefresh = 0, refreshing = false, rawCache = {};

class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

async function api(path, { token, method = 'GET', body, headers = {}, raw = false } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch('/v1' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  if (raw && res.ok) return res.text();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error?.code || 'error', data.error?.message || res.statusText);
  return data;
}

const currentBox = () => mailboxes.find((b) => b.id === currentBoxId) || null;
const isExpired = (b) => !b || Date.parse(b.expires_at) <= Date.now();
const saveBoxes = () => { store.set('mailboxes', mailboxes); store.set('current', currentBoxId); };

function forgetBox(id) {
  mailboxes = mailboxes.filter((b) => b.id !== id);
  if (currentBoxId === id) { currentBoxId = mailboxes[0]?.id || null; messages = []; selectedId = null; }
  saveBoxes();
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
  if (page === 'ai') renderConnection();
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
  $('navBoxes').textContent = mailboxes.length;
  if (!box) {
    $('currentAddress').innerHTML = '<span class="domain">还没有邮箱，点击「新建随机邮箱」</span>';
  } else {
    const [local, domain] = box.address.split('@');
    $('currentAddress').innerHTML = esc(local) + `<span class="domain">@${esc(domain)}</span>`;
  }
  updateExpiry();
}

function updateExpiry() {
  const box = currentBox();
  const left = box ? Math.max(0, Math.floor((Date.parse(box.expires_at) - Date.now()) / 1000)) : 0;
  const badge = document.querySelector('.address-label .pill');
  badge.classList.toggle('green', left > 0);
  badge.innerHTML = '<span class="dot" style="width:4px;height:4px"></span>' + (left > 0 ? '可接收' : box ? '已到期' : '未创建');
  if (!box) { $('expiryTime').textContent = '创建后开始计时'; $('liveStatus').textContent = '等待创建邮箱'; return; }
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
  const rows = messages.filter((m) => (filter !== 'unread' || !m.read) && (filter !== 'otp' || m.otp) &&
    (!q || [m.from.name, m.from.address, m.subject, m.preview, m.otp || ''].join(' ').toLowerCase().includes(q)));
  const box = currentBox();
  $('mailItems').innerHTML = rows.length
    ? rows.map((m) => `<button class="mail-item ${m.id === selectedId ? 'selected' : ''}" onclick="selectMessage('${esc(m.id)}')" aria-label="${esc(senderOf(m) + '：' + m.subject)}" aria-pressed="${m.id === selectedId}"><div class="mail-meta"><span class="mail-sender">${!m.read ? '<span class="unread-dot"></span>' : ''}${esc(senderOf(m))}</span><span class="mail-time" title="${esc(fullTime(m.received_at))}">${esc(timeAgo(m.received_at))}</span></div><div class="mail-subject">${esc(m.subject || '（无主题）')}</div><div class="mail-preview">${esc(m.preview)}</div>${m.otp && settings.detectOtp ? '<span class="mail-mini-tag">验证码</span>' : ''}</button>`).join('')
    : `<div class="empty">${icon(messages.length ? 'search' : 'inbox')}<h3>${messages.length ? '没有找到符合条件的邮件' : box ? '邮箱就绪，静候来信。' : '先创建一个邮箱'}</h3><p>${messages.length ? '换个关键词或筛选条件试试。' : box ? '复制上方地址去注册，邮件到达后会自动出现在这里。' : '地址随机生成，到期自动清理。'}</p>${box ? '' : '<button class="btn primary" onclick="openCreate()">新建随机邮箱</button>'}</div>`;
}

async function refreshInbox(manual = true) {
  const box = currentBox();
  if (!box || isExpired(box) || refreshing) { if (manual && box && isExpired(box)) toast('邮箱已到期，请新建一个邮箱'); return; }
  refreshing = true; lastRefresh = Date.now();
  const spinner = $('refreshButton').querySelector('svg');
  spinner.classList.add('loader');
  try {
    const before = new Set(messages.map((m) => m.id));
    const data = await api(`/mailboxes/${box.id}/messages?limit=100`, { token: box.token });
    if (currentBoxId !== box.id) return;
    messages = data.messages;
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
  try { details[id] = await api('/messages/' + id, { token: box.token }); if (selectedId === id) renderDetail(); }
  catch (err) { handleError(err, box); }
}
function backToList() { $('inboxSplit').classList.remove('reading'); }
function setBodyTab(tab) { bodyTab = tab; renderDetail(); if (tab === 'source') loadRaw(); }

async function loadRaw() {
  const id = selectedId; const box = currentBox();
  if (!id || rawCache[id] !== undefined) return;
  try { rawCache[id] = await api(`/messages/${id}/raw`, { token: box.token, raw: true }); if (selectedId === id) renderDetail(); }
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
  $('mailDetail').innerHTML = `<div class="detail-toolbar"><button class="icon-btn mobile-back" title="返回邮件列表" aria-label="返回邮件列表" onclick="backToList()">${icon('back')}</button><div class="segment"><button class="${bodyTab === 'html' ? 'active' : ''}" onclick="setBodyTab('html')">邮件正文</button><button class="${bodyTab === 'text' ? 'active' : ''}" onclick="setBodyTab('text')">纯文本</button><button class="${bodyTab === 'source' ? 'active' : ''}" onclick="setBodyTab('source')">源码</button></div><div class="detail-tools"><button class="icon-btn" title="复制邮件正文" aria-label="复制邮件正文" onclick="copyText(details[selectedId]?.text,'邮件正文已复制')">${icon('copy')}</button><button class="icon-btn" title="删除邮件" aria-label="删除邮件" onclick="$('deleteModal').showModal()">${icon('trash')}</button></div></div><div class="detail-content"><h2 class="detail-subject">${esc(summary.subject || '（无主题）')}</h2><div class="sender-block"><div class="sender-avatar">${esc(initialOf(summary))}</div><div class="sender-info"><div class="sender-name">${esc(summary.from.name || summary.from.address)}${summary.from.name ? `<span>&lt;${esc(summary.from.address)}&gt;</span>` : ''}</div><div class="sender-to">发送至 ${esc(box?.address || summary.to)}</div></div><div class="sender-date">${esc(fullTime(summary.received_at))}</div></div>${content}</div><div class="mail-bottom"><span>${icon('shield')}外部资源已禁用</span><span>${(summary.size / 1024).toFixed(1)} KB</span></div>`;
  const frame = $('mailDetail').querySelector('.mail-frame');
  if (frame && m) frame.srcdoc = frameDoc(m.html);
}

async function deleteMessage() {
  const box = currentBox(); const id = selectedId;
  $('deleteModal').close();
  if (!box || !id) return;
  try {
    await api('/messages/' + id, { token: box.token, method: 'DELETE' });
    messages = messages.filter((m) => m.id !== id); delete details[id];
    selectedId = null; backToList(); renderList(); renderDetail(); toast('邮件已删除');
  } catch (err) { handleError(err, box); }
}

function fillDomainSelect(select, value) {
  select.innerHTML = config.domains.map((d) => `<option ${d === value ? 'selected' : ''}>${esc(d)}</option>`).join('');
}
function fillTtlSelect(select, value) {
  const options = [...new Set([1, config.default_ttl_hours, 24, 72].filter((h) => h <= config.max_ttl_hours))].sort((a, b) => a - b);
  select.innerHTML = options.map((h) => `<option value="${h}" ${h === value ? 'selected' : ''}>${TTL_LABELS[h] || h + ' 小时'}</option>`).join('');
}

function openCreate() {
  if (!config.domains.length) { toast('服务还没有配置收信域名'); return; }
  fillDomainSelect($('createDomain'), settings.domain || config.domains[0]);
  fillTtlSelect($('createTtl'), settings.ttl);
  $('passwordField').hidden = !config.password_required;
  $('createPassword').value = store.get('sitePassword', '');
  updateCreatePreview();
  $('createModal').showModal();
}
function updateCreatePreview() { $('newAddressPreview').textContent = '随机前缀@' + $('createDomain').value; }

$('createForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = e.submitter || $('createForm').querySelector('[type=submit]');
  submit.disabled = true;
  const password = $('createPassword').value;
  try {
    const box = await api('/mailboxes', {
      method: 'POST',
      body: { domain: $('createDomain').value, ttl_hours: Number($('createTtl').value) },
      headers: password ? { 'X-Site-Password': password } : {},
    });
    if (password) store.set('sitePassword', password);
    mailboxes.unshift({ id: box.id, address: box.address, token: box.token, created_at: box.created_at, expires_at: box.expires_at });
    $('createModal').close();
    switchBox(box.id);
    toast('随机邮箱已创建');
  } catch (err) {
    if (err.code === 'password_required') { $('passwordField').hidden = false; $('createPassword').focus(); toast('访问密码不正确'); }
    else handleError(err);
  } finally { submit.disabled = false; }
});

function switchBox(id) {
  if (!mailboxes.some((b) => b.id === id)) return;
  currentBoxId = id; saveBoxes();
  messages = []; details = {}; rawCache = {}; selectedId = null; bodyTab = 'html';
  $('mailSearch').value = '';
  setFilter('all'); renderAddress(); renderDetail(); backToList();
  navigate('inbox');
  refreshInbox(false);
}

async function deleteBox(id) {
  const box = mailboxes.find((b) => b.id === id);
  if (!box || !confirm(`删除 ${box.address} 及其全部邮件？`)) return;
  try { await api('/mailboxes/' + id, { token: box.token, method: 'DELETE' }); } catch (err) { if (err.code !== 'mailbox_not_found') { handleError(err, box); return; } }
  forgetBox(id); renderAll(); loadBoxes(); toast('邮箱已删除');
}

let boxStats = {};
async function loadBoxes() {
  renderBoxes();
  const results = await Promise.all(mailboxes.map((b) => api('/mailboxes/' + b.id, { token: b.token }).then((d) => [b.id, d]).catch((err) => [b.id, err])));
  let changed = false;
  for (const [id, r] of results) {
    if (r instanceof ApiError && r.code === 'mailbox_not_found') { forgetBox(id); changed = true; }
    else if (!(r instanceof Error)) boxStats[id] = r;
  }
  if (changed) renderAll();
  renderBoxes();
}

function renderBoxes() {
  $('statBoxes').innerHTML = mailboxes.filter((b) => !isExpired(b)).length + '<span>个</span>';
  $('statMails').innerHTML = mailboxes.reduce((n, b) => n + (boxStats[b.id]?.message_count || 0), 0) + '<span>封</span>';
  $('statTtl').innerHTML = esc(settings.ttl) + '<span>小时</span>';
  $('boxRows').innerHTML = mailboxes.length
    ? mailboxes.map((b) => { const s = boxStats[b.id]; const expired = isExpired(b); return `<tr><td><div class="box-mail">${icon('mail')}<span class="mono">${esc(b.address)}</span>${b.id === currentBoxId ? '<span class="pill blue" style="font-size:8px">当前</span>' : ''}</div></td><td><span class="pill ${expired ? '' : 'green'}"><span class="dot" style="width:4px;height:4px"></span>${expired ? '已过期' : '可接收'}</span></td><td>${s ? s.message_count + ' 封' : '—'}</td><td class="muted">${esc(fullTime(b.expires_at))}</td><td><div class="box-actions"><button class="btn" onclick="switchBox('${esc(b.id)}')">打开收件箱${icon('chevron', 'icon')}</button><button class="icon-btn" title="删除邮箱" aria-label="删除邮箱" onclick="deleteBox('${esc(b.id)}')">${icon('trash')}</button></div></td></tr>`; }).join('')
    : `<tr><td colspan="5" class="muted" style="text-align:center;padding:28px">还没有邮箱。<button class="btn" onclick="openCreate()">新建随机邮箱</button></td></tr>`;
}

const apiKey = () => store.get('apiKey', '') || '<YOUR_API_KEY>';
function saveApiKey(value) { store.set('apiKey', value.trim()); renderConnection(); }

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
  if (document.activeElement !== $('demoToken')) $('demoToken').value = store.get('apiKey', '');
}
function setConnect(type) { connectTab = type; renderConnection(); }
function toggleToken() { const hide = $('demoToken').type === 'password'; $('demoToken').type = hide ? 'text' : 'password'; $('revealToken').textContent = hide ? '隐藏' : '显示'; }

function toggleSetting(el) { el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true'); }
function toggleTheme(force) {
  const dark = typeof force === 'boolean' ? force : !document.body.classList.contains('dark');
  document.body.classList.toggle('dark', dark); $('darkMode').setAttribute('aria-checked', String(dark)); store.set('dark', dark);
}
function renderSettings() {
  fillDomainSelect($('defaultDomain'), settings.domain || config.domains[0]);
  fillTtlSelect($('defaultTtl'), settings.ttl);
  $('autoRefresh').setAttribute('aria-checked', String(settings.autoRefresh));
  $('detectOtp').setAttribute('aria-checked', String(settings.detectOtp));
}
function saveSettings() {
  settings = { domain: $('defaultDomain').value, ttl: Number($('defaultTtl').value), autoRefresh: $('autoRefresh').getAttribute('aria-checked') === 'true', detectOtp: $('detectOtp').getAttribute('aria-checked') === 'true' };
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
  if (settings.ttl > config.max_ttl_hours) settings.ttl = config.default_ttl_hours;
  mailboxes = mailboxes.filter((b) => !isExpired(b));
  if (!currentBox()) currentBoxId = mailboxes[0]?.id || null;
  saveBoxes();
  renderSettings(); renderAll(); renderConnection();
  navigate(location.hash.slice(1) || 'inbox');
  refreshInbox(false);
}

window.addEventListener('hashchange', () => navigate(location.hash.slice(1) || 'inbox'));
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && !document.querySelector('dialog[open]')) { e.preventDefault(); navigate('inbox'); backToList(); $('mailSearch').focus(); }
  if (e.key === 'Escape') toggleSidebar(false);
});
document.querySelectorAll('dialog').forEach((d) => d.addEventListener('click', (e) => { const r = d.getBoundingClientRect(); if (e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) d.close(); }));
setInterval(() => {
  updateExpiry();
  const box = currentBox();
  if (box && isExpired(box) && messages.length) { messages = []; selectedId = null; renderList(); renderDetail(); }
  if (settings.autoRefresh && !document.hidden && Date.now() - lastRefresh > 10000) refreshInbox(false);
}, 1000);
boot();
