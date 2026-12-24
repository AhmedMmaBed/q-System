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

export function live({ state, call }) {
  const es = new EventSource('/api/events');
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

export function loginForm(el, title, done) {
  el.innerHTML = `<form class="login"><h1>${title}</h1>
    <label>اسم الدخول<input name="username" dir="ltr" autocomplete="username" autocapitalize="none" required></label>
    <label>كلمة المرور<input name="password" type="password" dir="ltr" autocomplete="current-password" required></label>
    <p class="error" role="alert"></p><button class="primary">تسجيل الدخول</button></form>`;
  $('form', el).onsubmit = async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/login', Object.fromEntries(new FormData(e.target))); done(); }
    catch (err) { $('.error', el).textContent = err.message; }
  };
}
export async function logout() { await api('POST', '/api/logout', {}); location.reload(); }
