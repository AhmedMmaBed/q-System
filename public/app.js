export const $ = (s, r = document) => r.querySelector(s);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const COLORS = ['#0b7285', '#b4325f', '#4d6b1f', '#5b4bb5', '#b3480e', '#1c64b8', '#8a3ea0', '#2b7a53'];
export const colorOf = (prefix) => COLORS[(prefix.charCodeAt(0) - 65) % COLORS.length];

export async function api(method, url, body) {
  let r;
  try {
    r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  } catch { throw new Error('لا يوجد اتصال بالسيرفر. تأكد من الشبكة'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || 'حدث خطأ. حاول مرة أخرى'), { status: r.status });
  return data;
}

export const branchKey = new URLSearchParams(location.search).get('b') || 'none';
export function live({ state, call }, key) {
  const es = new EventSource('/api/events' + (key ? '?b=' + encodeURIComponent(key) : ''));
  es.addEventListener('state', (e) => state(JSON.parse(e.data)));
  if (call) es.addEventListener('call', (e) => call(JSON.parse(e.data)));
  es.onopen = () => document.body.classList.remove('offline');
  es.onerror = () => {
    document.body.classList.add('offline');
    if (es.readyState === 2) setTimeout(() => location.reload(), 5000);
  };
}

let timer;
export function toast(message, bad) {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = message;
  t.className = bad ? 'show bad' : 'show';
  clearTimeout(timer);
  timer = setTimeout(() => (t.className = ''), 4000);
}

const HOME = { owner: '/owner', admin: '/admin', staff: '/staff' };
const goHome = (role) => { if (location.pathname === HOME[role]) return false; location.replace(HOME[role]); return true; };

export function loginForm(el, done) {
  if ($('.login', el)) return;
  el.innerHTML = `<form class="login"><h1>تسجيل الدخول</h1>
    <label>اسم الدخول<input name="username" dir="ltr" autocomplete="username" autocapitalize="none" required></label>
    <label>كلمة المرور<input name="password" type="password" dir="ltr" autocomplete="current-password" required></label>
    <p class="error" role="alert"></p><button class="primary">دخول</button></form>`;
  $('form', el).onsubmit = async (e) => {
    e.preventDefault();
    try {
      const { role } = await api('POST', '/api/login', Object.fromEntries(new FormData(e.target)));
      if (!goHome(role)) done();
    } catch (err) { $('.error', el).textContent = err.message; }
  };
}
// Shared failure handling for the signed-in pages.
export async function denied(e, el, load) {
  if (e.status === 401) loginForm(el, load);
  else if (e.status === 403) goHome((await api('GET', '/api/session')).role);
  else if (e.status === 402) {
    el.innerHTML = `<div class="bar"><h1>نظام الدور</h1><button id="out">تسجيل الخروج</button></div><p class="blocked">${esc(e.message)}</p>`;
  } else toast(e.message, true);
}
export async function logout() { await api('POST', '/api/logout', {}); location.reload(); }

// ---------- forms ----------
export async function submit(e, method, url, body, ok, after) {
  e.preventDefault();
  try { await api(method, url, body(new FormData(e.target))); toast(ok); after?.(); }
  catch (err) { const p = $('.error', e.target); if (p) p.textContent = err.message; else toast(err.message, true); }
}
export function openForm(html, method, url, body, done, ok = 'تم الحفظ', save = 'حفظ') {
  const dlg = document.createElement('dialog');
  dlg.className = 'form';
  dlg.innerHTML = `<form>${html}<p class="error" role="alert"></p><div class="btns"><button class="primary">${save}</button><button type="button" class="plain" data-cancel>رجوع</button></div></form>`;
  document.body.append(dlg);
  dlg.onclose = () => dlg.remove();
  $('[data-cancel]', dlg).onclick = () => dlg.close();
  $('form', dlg).onsubmit = (e) => submit(e, method, url, body, ok, () => { dlg.close(); done(); });
  dlg.showModal();
  return dlg;
}
export const passwordForm = `<form id="pass"><h2>كلمة المرور</h2><label>الحالية<input type="password" name="current" dir="ltr" autocomplete="current-password" required></label>
  <label>الجديدة<input type="password" name="password" dir="ltr" autocomplete="new-password" minlength="6" required></label><button class="primary">تغيير كلمة المرور</button></form>`;
export const bindPassword = () => ($('#pass').onsubmit = (e) => submit(e, 'PUT', '/api/password', (f) => Object.fromEntries(f), 'تم تغيير كلمة المرور', () => e.target.reset()));

// ---------- subscriptions ----------
export const STATUS = { active: 'سارٍ', grace: 'فترة سماح', expired: 'منتهٍ', stopped: 'موقوف' };
export const money = (n, currency) => `<span class="money">${(n / 1000).toLocaleString('en', { minimumFractionDigits: n % 1000 ? 3 : 0 })}</span> ${esc(currency)}`;
export const day = (d) => `<span class="code thin">${typeof d === 'number' ? new Date(d).toLocaleDateString('en-GB') : d.split('-').reverse().join('/')}</span>`;
