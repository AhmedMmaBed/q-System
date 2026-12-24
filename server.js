import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const ROOT = import.meta.dirname;
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'queue.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE,
  pass TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'staff',
  counter TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS staff_services (
  staff_id INTEGER NOT NULL REFERENCES staff(id), service_id INTEGER NOT NULL REFERENCES services(id),
  PRIMARY KEY (staff_id, service_id));
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY, day TEXT NOT NULL, service_id INTEGER NOT NULL REFERENCES services(id),
  number INTEGER NOT NULL, code TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'waiting',
  staff_id INTEGER REFERENCES staff(id), counter TEXT,
  created_at INTEGER NOT NULL, called_at INTEGER, ended_at INTEGER, UNIQUE (day, code));
CREATE INDEX IF NOT EXISTS tickets_queue ON tickets(day, status, service_id);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id), expires INTEGER NOT NULL);
`);

const cache = new Map();
const q = (sql) => cache.get(sql) || cache.set(sql, db.prepare(sql)).get(sql);
const all = (sql, ...a) => q(sql).all(...a);
const one = (sql, ...a) => q(sql).get(...a);
const run = (sql, ...a) => q(sql).run(...a);
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

class Fail extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- passwords and sessions ----------
const hash = (p) => {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(p, salt, 32).toString('hex');
};
const verify = (p, stored) => {
  const [salt, key] = stored.split(':').map((x) => Buffer.from(x, 'hex'));
  return crypto.timingSafeEqual(crypto.scryptSync(p, salt, 32), key);
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DUMMY = hash('x');
const SESSION_MS = 12 * 3600e3;

if (!one("SELECT 1 FROM staff WHERE role = 'admin'")) {
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString('base64url');
  run("INSERT INTO staff (name, username, pass, role) VALUES ('المدير', 'admin', ?, 'admin')", hash(password));
  console.log(process.env.ADMIN_PASSWORD
    ? 'Admin account created: admin / (ADMIN_PASSWORD)'
    : `Admin account created: admin / ${password}  (shown once, change it from the admin page)`);
  for (const [name, prefix] of [['خدمة العملاء', 'A'], ['الحسابات', 'B'], ['استلام المعاملات', 'C']])
    run('INSERT INTO services (name, prefix) VALUES (?, ?)', name, prefix);
  run("INSERT INTO settings VALUES ('org', 'مركز الخدمة'), ('print', '1')");
}

// ---------- state ----------
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const settings = () => Object.fromEntries(all('SELECT key, value FROM settings').map((r) => [r.key, r.value]));

function publicState() {
  const day = today();
  const s = settings();
  const staff = all(`SELECT ss.service_id, s.name, s.counter FROM staff_services ss JOIN staff s ON s.id = ss.staff_id
    WHERE s.active = 1 ORDER BY s.counter, s.id`);
  const serving = all(`SELECT t.id, t.service_id, t.code, t.counter, s.name staff, t.called_at FROM tickets t
    JOIN staff s ON s.id = t.staff_id WHERE t.day = ? AND t.status = 'serving' ORDER BY t.called_at DESC`, day);
  const waiting = new Map(all(`SELECT service_id, COUNT(*) n FROM tickets
    WHERE day = ? AND status = 'waiting' GROUP BY service_id`, day).map((r) => [r.service_id, r.n]));
  return {
    org: s.org, print: s.print === '1',
    services: all('SELECT id, name, prefix FROM services WHERE active = 1 ORDER BY prefix').map((v) => ({
      ...v,
      waiting: waiting.get(v.id) || 0,
      staff: staff.filter((x) => x.service_id === v.id).map(({ name, counter }) => ({ name, counter })),
      serving: serving.filter((x) => x.service_id === v.id),
    })),
  };
}

const clients = new Set();
const emit = (event, data) => {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(msg);
};
const changed = () => emit('state', publicState());

let lastDay = today();
setInterval(() => {
  for (const c of clients) c.write(': ping\n\n');
  if (today() !== lastDay) { lastDay = today(); changed(); }
}, 20000).unref();

// ---------- queue ----------
function takeTicket(serviceId) {
  return tx(() => {
    const sv = one('SELECT * FROM services WHERE id = ? AND active = 1', serviceId);
    if (!sv) throw new Fail(404, 'الخدمة غير متاحة حالياً');
    const day = today();
    const { n } = one('SELECT COALESCE(MAX(number), 0) + 1 n FROM tickets WHERE day = ? AND substr(code, 1, 1) = ?', day, sv.prefix);
    const { ahead } = one("SELECT COUNT(*) ahead FROM tickets WHERE day = ? AND service_id = ? AND status = 'waiting'", day, sv.id);
    const code = sv.prefix + String(n).padStart(3, '0');
    const now = Date.now();
    run('INSERT INTO tickets (day, service_id, number, code, created_at) VALUES (?, ?, ?, ?, ?)', day, sv.id, n, code, now);
    return { code, service: sv.name, prefix: sv.prefix, ahead, created_at: now };
  });
}
const currentOf = (u) => one(`SELECT t.id, t.code, t.called_at, t.counter, v.name service, v.prefix FROM tickets t
  JOIN services v ON v.id = t.service_id WHERE t.day = ? AND t.staff_id = ? AND t.status = 'serving'`, today(), u.id);
const endCurrent = (u, status) =>
  run("UPDATE tickets SET status = ?, ended_at = ? WHERE staff_id = ? AND day = ? AND status = 'serving'", status, Date.now(), u.id, today()).changes;

function callNext(u) {
  return tx(() => {
    if (!u.counter) throw new Fail(400, 'لم يتم تحديد شباك لك. اطلب من المدير تحديده');
    const t = one(`SELECT t.id FROM tickets t JOIN staff_services ss ON ss.service_id = t.service_id AND ss.staff_id = ?
      WHERE t.day = ? AND t.status = 'waiting' ORDER BY t.id LIMIT 1`, u.id, today());
    if (!t) throw new Fail(409, 'لا يوجد أحد في الانتظار');
    endCurrent(u, 'done');
    run("UPDATE tickets SET status = 'serving', staff_id = ?, counter = ?, called_at = ? WHERE id = ?", u.id, u.counter, Date.now(), t.id);
    return currentOf(u);
  });
}
const announce = (t) => { changed(); emit('call', { code: t.code, counter: t.counter, service: t.service, prefix: t.prefix }); };

// ---------- validation ----------
const text = (v, label, max = 60) => {
  v = typeof v === 'string' ? v.trim() : '';
  if (!v) throw new Fail(400, `اكتب ${label}`);
  if (v.length > max) throw new Fail(400, `${label} أطول من ${max} حرف`);
  return v;
};
const password = (v) => {
  if (typeof v !== 'string' || v.length < 6) throw new Fail(400, 'كلمة المرور يجب ألا تقل عن 6 أحرف');
  if (v.length > 200) throw new Fail(400, 'كلمة المرور طويلة جداً');
  return v;
};
const unique = (fn, message) => {
  try { return fn(); } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new Fail(409, message);
    throw e;
  }
};
const prefixOf = (v) => {
  v = String(v || '').trim().toUpperCase();
  if (!/^[A-Z]$/.test(v)) throw new Fail(400, 'رمز الخدمة حرف إنجليزي واحد من A إلى Z');
  return v;
};

function saveStaff(id, b) {
  const name = text(b.name, 'اسم الموظف');
  const username = text(b.username, 'اسم الدخول', 40).toLowerCase();
  const counter = text(String(b.counter ?? ''), 'رقم الشباك', 10);
  const active = b.active === false ? 0 : 1;
  const ids = [...new Set((Array.isArray(b.services) ? b.services : []).map(Number))];
  if (active && !ids.length) throw new Fail(400, 'اختر خدمة واحدة على الأقل للموظف');
  for (const s of ids) if (!one('SELECT 1 FROM services WHERE id = ?', s)) throw new Fail(400, 'خدمة غير موجودة');
  const pass = !id || b.password ? hash(password(b.password)) : null;
  unique(() => tx(() => {
    if (id) {
      if (!one("SELECT 1 FROM staff WHERE id = ? AND role = 'staff'", id)) throw new Fail(404, 'الموظف غير موجود');
      run('UPDATE staff SET name = ?, username = ?, counter = ?, active = ? WHERE id = ?', name, username, counter, active, id);
      if (pass) run('UPDATE staff SET pass = ? WHERE id = ?', pass, id);
      if (pass || !active) run('DELETE FROM sessions WHERE staff_id = ?', id);
      // A customer being served by someone who was stopped goes back to the front of the queue.
      if (!active) run("UPDATE tickets SET status = 'waiting', staff_id = NULL, counter = NULL, called_at = NULL WHERE staff_id = ? AND status = 'serving'", id);
    } else {
      id = Number(run('INSERT INTO staff (name, username, pass, counter, active) VALUES (?, ?, ?, ?, ?)', name, username, pass, counter, active).lastInsertRowid);
    }
    run('DELETE FROM staff_services WHERE staff_id = ?', id);
    for (const s of ids) run('INSERT INTO staff_services VALUES (?, ?)', id, s);
  }), 'اسم الدخول مستخدم لموظف آخر');
}

function adminData() {
  const links = all('SELECT * FROM staff_services');
  const served = new Map(all("SELECT staff_id, COUNT(*) n FROM tickets WHERE day = ? AND status = 'done' GROUP BY staff_id", today()).map((r) => [r.staff_id, r.n]));
  return {
    state: publicState(),
    services: all('SELECT * FROM services ORDER BY prefix'),
    staff: all("SELECT id, name, username, counter, active FROM staff WHERE role = 'staff' ORDER BY active DESC, name").map((s) => ({
      ...s, services: links.filter((l) => l.staff_id === s.id).map((l) => l.service_id), served: served.get(s.id) || 0,
    })),
    today: one(`SELECT COUNT(*) total, COALESCE(SUM(status = 'waiting'), 0) waiting, COALESCE(SUM(status = 'done'), 0) done,
      COALESCE(SUM(status = 'noshow'), 0) noshow, ROUND(AVG(called_at - created_at) / 60000.0) wait FROM tickets WHERE day = ?`, today()),
  };
}

// ---------- rate limits ----------
const hits = new Map();
function limit(key, max, ms) {
  const now = Date.now();
  if (hits.size > 5000) for (const [k, v] of hits) if (v.until < now) hits.delete(k);
  let h = hits.get(key);
  if (!h || h.until < now) hits.set(key, (h = { n: 0, until: now + ms }));
  if (++h.n > max) throw new Fail(429, 'محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى');
}

// ---------- routes: [method, pattern, role, handler] ----------
const routes = [
  ['GET', /^\/api\/state$/, null, () => publicState()],
  ['POST', /^\/api\/tickets$/, null, ({ body, ip }) => {
    limit('t' + ip, 60, 60e3);
    const t = takeTicket(Number(body.service_id) || 0);
    changed();
    return t;
  }],
  ['POST', /^\/api\/login$/, null, ({ body, req, res }) => {
    const username = String(body.username || '').trim().toLowerCase().slice(0, 40);
    limit('l' + username, 10, 5 * 60e3);
    const u = one('SELECT * FROM staff WHERE username = ? AND active = 1', username);
    if (!verify(String(body.password || '').slice(0, 200), u ? u.pass : DUMMY) || !u) throw new Fail(401, 'اسم الدخول أو كلمة المرور غير صحيحة');
    hits.delete('l' + username);
    const token = crypto.randomBytes(32).toString('base64url');
    run('DELETE FROM sessions WHERE expires < ?', Date.now());
    run('INSERT INTO sessions VALUES (?, ?, ?)', sha(token), u.id, Date.now() + SESSION_MS);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
    return { role: u.role };
  }],
  ['POST', /^\/api\/logout$/, null, ({ sid, res }) => {
    if (sid) run('DELETE FROM sessions WHERE token = ?', sha(sid));
    res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return {};
  }],

  ['GET', /^\/api\/me$/, 'staff', ({ user }) => ({
    name: user.name, counter: user.counter, current: currentOf(user) || null,
    services: all('SELECT v.id, v.name, v.prefix FROM services v JOIN staff_services ss ON ss.service_id = v.id WHERE ss.staff_id = ? ORDER BY v.prefix', user.id),
    waiting: all(`SELECT t.code, t.created_at, v.name service, v.prefix FROM tickets t
      JOIN staff_services ss ON ss.service_id = t.service_id AND ss.staff_id = ? JOIN services v ON v.id = t.service_id
      WHERE t.day = ? AND t.status = 'waiting' ORDER BY t.id`, user.id, today()),
  })],
  ['POST', /^\/api\/next$/, 'staff', ({ user }) => { const t = callNext(user); announce(t); return t; }],
  ['POST', /^\/api\/recall$/, 'staff', ({ user }) => {
    const t = currentOf(user);
    if (!t) throw new Fail(409, 'لا يوجد رقم حالي لإعادة ندائه');
    announce(t);
    return t;
  }],
  ['POST', /^\/api\/(done|noshow)$/, 'staff', ({ user, m }) => {
    if (!endCurrent(user, m[1])) throw new Fail(409, 'لا يوجد رقم حالي');
    changed();
    return {};
  }],

  ['GET', /^\/api\/admin$/, 'admin', () => adminData()],
  ['POST', /^\/api\/admin\/staff$/, 'admin', ({ body }) => { saveStaff(null, body); changed(); return {}; }],
  ['PUT', /^\/api\/admin\/staff\/(\d+)$/, 'admin', ({ body, m }) => { saveStaff(Number(m[1]), body); changed(); return {}; }],
  ['POST', /^\/api\/admin\/services$/, 'admin', ({ body }) => {
    const name = text(body.name, 'اسم الخدمة'), prefix = prefixOf(body.prefix);
    unique(() => run('INSERT INTO services (name, prefix) VALUES (?, ?)', name, prefix), 'هذا الرمز مستخدم لخدمة أخرى');
    changed();
    return {};
  }],
  ['PUT', /^\/api\/admin\/services\/(\d+)$/, 'admin', ({ body, m }) => {
    const id = Number(m[1]), name = text(body.name, 'اسم الخدمة'), prefix = prefixOf(body.prefix);
    const active = body.active === false ? 0 : 1;
    if (!active && one("SELECT 1 FROM tickets WHERE service_id = ? AND day = ? AND status IN ('waiting', 'serving')", id, today()))
      throw new Fail(409, 'لا يمكن إيقاف الخدمة وفيها عملاء الآن. أنهِ الدور أولاً');
    const r = unique(() => run('UPDATE services SET name = ?, prefix = ?, active = ? WHERE id = ?', name, prefix, active, id), 'هذا الرمز مستخدم لخدمة أخرى');
    if (!r.changes) throw new Fail(404, 'الخدمة غير موجودة');
    changed();
    return {};
  }],
  ['PUT', /^\/api\/admin\/settings$/, 'admin', ({ body }) => {
    const org = text(body.org, 'اسم المكان');
    run("UPDATE settings SET value = ? WHERE key = 'org'", org);
    run("UPDATE settings SET value = ? WHERE key = 'print'", body.print ? '1' : '0');
    changed();
    return {};
  }],
  ['PUT', /^\/api\/admin\/password$/, 'admin', ({ body, user, sid }) => {
    if (!verify(String(body.current || ''), user.pass)) throw new Fail(400, 'كلمة المرور الحالية غير صحيحة');
    run('UPDATE staff SET pass = ? WHERE id = ?', hash(password(body.password)), user.id);
    run('DELETE FROM sessions WHERE staff_id = ? AND token <> ?', user.id, sha(sid));
    return {};
  }],
];

const readBody = async (req) => {
  if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new Fail(415, 'JSON only');
  let size = 0; const parts = [];
  for await (const c of req) { if ((size += c.length) > 20000) throw new Fail(413, 'الطلب كبير جداً'); parts.push(c); }
  try {
    const b = JSON.parse(Buffer.concat(parts).toString() || '{}');
    if (b && typeof b === 'object') return b;
  } catch { /* handled below */ }
  throw new Fail(400, 'طلب غير صحيح');
};

const PAGES = { '/': 'index.html', '/kiosk': 'kiosk.html', '/display': 'display.html', '/staff': 'staff.html', '/admin': 'admin.html' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' };
const files = new Map(Object.entries(PAGES));
for (const f of fs.readdirSync(path.join(ROOT, 'public'), { recursive: true }))
  if (/\.(css|js|woff2)$/.test(f)) files.set('/' + f.split(path.sep).join('/'), f);

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (url === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 2000\nevent: state\ndata: ${JSON.stringify(publicState())}\n\n`);
      clients.add(res);
      res.on('close', () => clients.delete(res));
      return;
    }
    if (url.startsWith('/api/')) {
      const sid = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
      for (const [method, re, role, fn] of routes) {
        const m = method === req.method && re.exec(url);
        if (!m) continue;
        const user = role && sid && one(`SELECT s.* FROM sessions x JOIN staff s ON s.id = x.staff_id
          WHERE x.token = ? AND x.expires > ? AND s.active = 1`, sha(sid), Date.now());
        if (role && !user) throw new Fail(401, 'سجّل الدخول أولاً');
        if (role && user.role !== role) throw new Fail(403, 'هذا الحساب ليس له صلاحية لهذه الصفحة');
        const body = method === 'GET' ? {} : await readBody(req);
        const out = JSON.stringify(fn({ req, res, body, m, user, sid, ip: req.socket.remoteAddress }));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(out);
      }
      throw new Fail(404, 'غير موجود');
    }
    const file = req.method === 'GET' && files.get(url);
    if (!file) throw new Fail(404, 'غير موجود');
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)],
      'Cache-Control': file.endsWith('.woff2') ? 'max-age=31536000' : 'no-cache',
      'X-Frame-Options': 'SAMEORIGIN',
    });
    fs.createReadStream(path.join(ROOT, 'public', file)).pipe(res);
  } catch (e) {
    if (!(e instanceof Fail)) console.error(e);
    if (res.headersSent) return res.end();
    res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e instanceof Fail ? e.message : 'حدث خطأ في السيرفر. حاول مرة أخرى' }));
  }
});
server.listen(process.env.PORT || 3000, () => console.log(`Queue system on http://localhost:${server.address().port}`));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
