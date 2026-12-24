import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const ROOT = import.meta.dirname;
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'queue.db'));
const VERSION = 2;
const { user_version } = db.prepare('PRAGMA user_version').get();
if (user_version !== VERSION && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'staff'").get()) {
  console.error('This database was made by the single-company version. Point DATA_DIR at a new folder, or move the old data folder away.');
  process.exit(1);
}
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA user_version = ${VERSION};
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- price and payments are stored in thousandths of the currency unit; paid_until is the last covered day
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL DEFAULT 0, paid_until TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  amount INTEGER NOT NULL, months INTEGER NOT NULL, method TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  from_day TEXT NOT NULL, to_day TEXT NOT NULL, prev_until TEXT NOT NULL,
  created_at INTEGER NOT NULL, voided INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS branches (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
  name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, print INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL REFERENCES branches(id),
  name TEXT NOT NULL, prefix TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, UNIQUE (branch_id, prefix));
-- role: owner (no company), admin (a company, no branch), staff (one branch)
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY, company_id INTEGER REFERENCES companies(id), branch_id INTEGER REFERENCES branches(id),
  name TEXT NOT NULL, username TEXT NOT NULL UNIQUE, pass TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'staff',
  counter TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS staff_services (
  staff_id INTEGER NOT NULL REFERENCES staff(id), service_id INTEGER NOT NULL REFERENCES services(id),
  PRIMARY KEY (staff_id, service_id));
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY, day TEXT NOT NULL, branch_id INTEGER NOT NULL REFERENCES branches(id),
  service_id INTEGER NOT NULL REFERENCES services(id),
  number INTEGER NOT NULL, code TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'waiting',
  staff_id INTEGER REFERENCES staff(id), counter TEXT,
  created_at INTEGER NOT NULL, called_at INTEGER, ended_at INTEGER, UNIQUE (day, branch_id, code));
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

if (!one("SELECT 1 FROM staff WHERE role = 'owner'")) {
  const password = process.env.OWNER_PASSWORD || crypto.randomBytes(6).toString('base64url');
  run("INSERT INTO staff (name, username, pass, role) VALUES ('الإدارة الرئيسية', 'owner', ?, 'owner')", hash(password));
  run("INSERT INTO settings VALUES ('currency', 'د.ك'), ('grace', '3')");
  console.log(process.env.OWNER_PASSWORD
    ? 'Owner account created: owner / (OWNER_PASSWORD)'
    : `Owner account created: owner / ${password}  (shown once, change it from the owner page)`);
}

// ---------- days and subscriptions ----------
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const addDays = (day, n) => new Date(Date.parse(day) + n * 864e5).toISOString().slice(0, 10);
const addMonths = (day, n) => {
  const [y, m, d] = day.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
};
const settings = () => Object.fromEntries(all('SELECT key, value FROM settings').map((r) => [r.key, r.value]));
// active -> grace (expired, still working) -> expired; stopped is the owner's own switch
function statusOf(c) {
  if (!c.active) return 'stopped';
  if (c.paid_until >= today()) return 'active';
  return addDays(c.paid_until, Number(settings().grace)) >= today() ? 'grace' : 'expired';
}
const usable = (c) => ['active', 'grace'].includes(statusOf(c));
const companyOf = (id) => one('SELECT * FROM companies WHERE id = ?', id);
const branchOpen = (b) => b.active && usable(companyOf(b.company_id));

// ---------- live state, one stream per branch ----------
function branchState(b) {
  if (!b) return { blocked: 'رابط الفرع غير صحيح. انسخه من لوحة المدير' };
  const company = companyOf(b.company_id);
  const head = { org: company.name, branch: b.name, print: !!b.print };
  if (!branchOpen(b)) return { ...head, blocked: 'الخدمة متوقفة مؤقتاً. راجع الاستقبال' };
  const day = today();
  const staff = all(`SELECT ss.service_id, s.name, s.counter FROM staff_services ss JOIN staff s ON s.id = ss.staff_id
    WHERE s.active = 1 AND s.branch_id = ? ORDER BY s.counter, s.id`, b.id);
  const serving = all(`SELECT t.id, t.service_id, t.code, t.counter, s.name staff, t.called_at FROM tickets t
    JOIN staff s ON s.id = t.staff_id WHERE t.day = ? AND t.branch_id = ? AND t.status = 'serving' ORDER BY t.called_at DESC`, day, b.id);
  const waiting = new Map(all(`SELECT service_id, COUNT(*) n FROM tickets
    WHERE day = ? AND branch_id = ? AND status = 'waiting' GROUP BY service_id`, day, b.id).map((r) => [r.service_id, r.n]));
  return {
    ...head,
    services: all('SELECT id, name, prefix FROM services WHERE active = 1 AND branch_id = ? ORDER BY prefix', b.id).map((v) => ({
      ...v,
      waiting: waiting.get(v.id) || 0,
      staff: staff.filter((x) => x.service_id === v.id).map(({ name, counter }) => ({ name, counter })),
      serving: serving.filter((x) => x.service_id === v.id),
    })),
  };
}
const branchById = (id) => one('SELECT * FROM branches WHERE id = ?', id);
const branchByKey = (key) => one('SELECT * FROM branches WHERE key = ?', String(key || ''));

const clients = new Map(); // response -> { branch } for screens, { company } for a company's admin page
const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
function changed(branchId) {
  const b = branchById(branchId), state = branchState(b);
  for (const [res, c] of clients) {
    if (c.branch === b.id) send(res, 'state', state);
    else if (c.company === b.company_id) send(res, 'state', {});
  }
}
const companyChanged = (id) => { for (const b of all('SELECT id FROM branches WHERE company_id = ?', id)) changed(b.id); };

let lastDay = today();
setInterval(() => {
  for (const c of clients.keys()) c.write(': ping\n\n');
  if (today() !== lastDay) { lastDay = today(); for (const c of all('SELECT id FROM companies')) companyChanged(c.id); }
}, 20000).unref();

// ---------- queue ----------
function takeTicket(b, serviceId) {
  return tx(() => {
    const sv = one('SELECT * FROM services WHERE id = ? AND branch_id = ? AND active = 1', serviceId, b.id);
    if (!sv) throw new Fail(404, 'الخدمة غير متاحة حالياً');
    const day = today();
    const { n } = one('SELECT COALESCE(MAX(number), 0) + 1 n FROM tickets WHERE day = ? AND branch_id = ? AND substr(code, 1, 1) = ?', day, b.id, sv.prefix);
    const { ahead } = one("SELECT COUNT(*) ahead FROM tickets WHERE day = ? AND service_id = ? AND status = 'waiting'", day, sv.id);
    const code = sv.prefix + String(n).padStart(3, '0');
    const now = Date.now();
    run('INSERT INTO tickets (day, branch_id, service_id, number, code, created_at) VALUES (?, ?, ?, ?, ?, ?)', day, b.id, sv.id, n, code, now);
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
function announce(u, t) {
  changed(u.branch_id);
  for (const [res, c] of clients) if (c.branch === u.branch_id) send(res, 'call', { code: t.code, counter: t.counter, service: t.service, prefix: t.prefix });
}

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
const amount = (v, label, min) => {
  const n = Math.round(Number(v) * 1000);
  if (v === '' || v == null || !Number.isFinite(n) || n < min || n > 1e9) throw new Fail(400, `اكتب ${label} بشكل صحيح`);
  return n;
};
const integer = (v, label, min, max) => {
  const n = Number(v);
  if (v === '' || v == null || !Number.isInteger(n) || n < min || n > max) throw new Fail(400, `${label} رقم من ${min} إلى ${max}`);
  return n;
};
const optional = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const username = (v) => text(v, 'اسم الدخول', 40).toLowerCase();
const TAKEN = 'اسم الدخول مستخدم. اختر اسماً آخر';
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

// Everything a company admin touches goes through these two, so one company can never reach another's rows.
function ownBranch(user, id) {
  const b = one('SELECT * FROM branches WHERE id = ? AND company_id = ?', Number(id) || 0, user.company_id);
  if (!b) throw new Fail(404, 'الفرع غير موجود');
  return b;
}
function ownStaff(user, id) {
  const s = one("SELECT * FROM staff WHERE id = ? AND company_id = ? AND role = 'staff'", Number(id) || 0, user.company_id);
  if (!s) throw new Fail(404, 'الموظف غير موجود');
  return s;
}
const busy = (column, id) => one(`SELECT 1 FROM tickets WHERE ${column} = ? AND day = ? AND status IN ('waiting', 'serving')`, id, today());

function saveStaff(user, old, b) {
  const branch = ownBranch(user, b.branch_id);
  const name = text(b.name, 'اسم الموظف'), login = username(b.username);
  const counter = text(String(b.counter ?? ''), 'رقم الشباك', 10);
  const active = b.active === false ? 0 : 1;
  const ids = [...new Set((Array.isArray(b.services) ? b.services : []).map(Number))];
  if (active && !ids.length) throw new Fail(400, 'اختر خدمة واحدة على الأقل للموظف');
  for (const s of ids) if (!one('SELECT 1 FROM services WHERE id = ? AND branch_id = ?', s, branch.id)) throw new Fail(400, 'اختر خدمات من نفس الفرع');
  const pass = !old || b.password ? hash(password(b.password)) : null;
  unique(() => tx(() => {
    let id = old?.id;
    if (old) {
      run('UPDATE staff SET name = ?, username = ?, counter = ?, active = ?, branch_id = ? WHERE id = ?', name, login, counter, active, branch.id, id);
      if (pass) run('UPDATE staff SET pass = ? WHERE id = ?', pass, id);
      if (pass || !active) run('DELETE FROM sessions WHERE staff_id = ?', id);
      // A customer being served by someone who was stopped or moved goes back to the front of the queue.
      if (!active || old.branch_id !== branch.id)
        run("UPDATE tickets SET status = 'waiting', staff_id = NULL, counter = NULL, called_at = NULL WHERE staff_id = ? AND status = 'serving'", id);
    } else {
      id = Number(run('INSERT INTO staff (company_id, branch_id, name, username, pass, counter, active) VALUES (?, ?, ?, ?, ?, ?, ?)',
        user.company_id, branch.id, name, login, pass, counter, active).lastInsertRowid);
    }
    run('DELETE FROM staff_services WHERE staff_id = ?', id);
    for (const s of ids) run('INSERT INTO staff_services VALUES (?, ?)', id, s);
  }), TAKEN);
  changed(branch.id);
  if (old && old.branch_id !== branch.id) changed(old.branch_id);
}
const newBranch = (companyId, name) => Number(run('INSERT INTO branches (company_id, name, key) VALUES (?, ?, ?)',
  companyId, name, crypto.randomBytes(9).toString('base64url')).lastInsertRowid);

const paymentsOf = (id) => all('SELECT id, amount, months, method, note, from_day, to_day, created_at, voided FROM payments WHERE company_id = ? ORDER BY id DESC', id);

function adminData(user) {
  const c = companyOf(user.company_id);
  const links = all('SELECT ss.* FROM staff_services ss JOIN staff s ON s.id = ss.staff_id WHERE s.company_id = ?', c.id);
  const served = new Map(all("SELECT staff_id, COUNT(*) n FROM tickets WHERE day = ? AND status = 'done' GROUP BY staff_id", today()).map((r) => [r.staff_id, r.n]));
  return {
    company: { name: c.name, price: c.price, paid_until: c.paid_until, status: statusOf(c), payments: paymentsOf(c.id).filter((p) => !p.voided) },
    currency: settings().currency,
    branches: all('SELECT id, name, key, print, active FROM branches WHERE company_id = ? ORDER BY active DESC, id', c.id).map((b) => ({
      ...b,
      state: branchState(branchById(b.id)),
      services: all('SELECT id, name, prefix, active FROM services WHERE branch_id = ? ORDER BY prefix', b.id),
      today: one(`SELECT COUNT(*) total, COALESCE(SUM(status = 'waiting'), 0) waiting, COALESCE(SUM(status = 'done'), 0) done,
        COALESCE(SUM(status = 'noshow'), 0) noshow, ROUND(AVG(called_at - created_at) / 60000.0) wait FROM tickets WHERE day = ? AND branch_id = ?`, today(), b.id),
    })),
    staff: all("SELECT id, branch_id, name, username, counter, active FROM staff WHERE company_id = ? AND role = 'staff' ORDER BY active DESC, name", c.id).map((s) => ({
      ...s, services: links.filter((l) => l.staff_id === s.id).map((l) => l.service_id), served: served.get(s.id) || 0,
    })),
  };
}

function ownerData() {
  const count = (sql, ...a) => new Map(all(sql, ...a).map((r) => [r.id, r.n]));
  const branches = count('SELECT company_id id, COUNT(*) n FROM branches WHERE active = 1 GROUP BY company_id');
  const staff = count("SELECT company_id id, COUNT(*) n FROM staff WHERE active = 1 AND role = 'staff' GROUP BY company_id");
  const tickets = count('SELECT b.company_id id, COUNT(*) n FROM tickets t JOIN branches b ON b.id = t.branch_id WHERE t.day = ? GROUP BY b.company_id', today());
  const d = new Date();
  return {
    settings: settings(),
    collected: one('SELECT COALESCE(SUM(amount), 0) n FROM payments WHERE voided = 0 AND created_at >= ?', new Date(d.getFullYear(), d.getMonth(), 1).getTime()).n,
    companies: all(`SELECT c.*, s.username, s.name admin_name FROM companies c
      JOIN staff s ON s.company_id = c.id AND s.role = 'admin' ORDER BY c.paid_until, c.id`).map((c) => ({
      ...c, status: statusOf(c), branches: branches.get(c.id) || 0, staff: staff.get(c.id) || 0, tickets: tickets.get(c.id) || 0,
    })),
    payments: all(`SELECT p.id, p.company_id, c.name company, p.amount, p.months, p.method, p.note, p.from_day, p.to_day, p.created_at, p.voided,
      p.id = (SELECT MAX(id) FROM payments x WHERE x.company_id = p.company_id AND x.voided = 0) latest
      FROM payments p JOIN companies c ON c.id = p.company_id ORDER BY p.id DESC LIMIT 300`),
  };
}
const companyFor = (id) => {
  const c = companyOf(Number(id));
  if (!c) throw new Fail(404, 'الشركة غير موجودة');
  return c;
};
const METHODS = ['كاش', 'تحويل بنكي', 'رابط دفع', 'شيك'];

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
  ['POST', /^\/api\/tickets$/, null, ({ body, ip }) => {
    limit('t' + ip, 60, 60e3);
    const b = branchByKey(body.branch);
    if (!b) throw new Fail(404, 'رابط الفرع غير صحيح. انسخه من لوحة المدير');
    if (!branchOpen(b)) throw new Fail(402, 'الخدمة متوقفة مؤقتاً. راجع الاستقبال');
    const t = takeTicket(b, Number(body.service_id) || 0);
    changed(b.id);
    return t;
  }],
  ['POST', /^\/api\/login$/, null, ({ body, req, res }) => {
    const login = String(body.username || '').trim().toLowerCase().slice(0, 40);
    limit('l' + login, 10, 5 * 60e3);
    const u = one('SELECT * FROM staff WHERE username = ? AND active = 1', login);
    if (!verify(String(body.password || '').slice(0, 200), u ? u.pass : DUMMY) || !u) throw new Fail(401, 'اسم الدخول أو كلمة المرور غير صحيحة');
    hits.delete('l' + login);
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

  ['GET', /^\/api\/session$/, 'any', ({ user }) => ({ role: user.role })],
  ['PUT', /^\/api\/password$/, 'any', ({ body, user, sid }) => {
    limit('p' + user.id, 10, 5 * 60e3);
    if (!verify(String(body.current || '').slice(0, 200), user.pass)) throw new Fail(400, 'كلمة المرور الحالية غير صحيحة');
    run('UPDATE staff SET pass = ? WHERE id = ?', hash(password(body.password)), user.id);
    run('DELETE FROM sessions WHERE staff_id = ? AND token <> ?', user.id, sha(sid));
    return {};
  }],

  ['GET', /^\/api\/me$/, 'staff', ({ user }) => ({
    name: user.name, branch: branchById(user.branch_id).name, key: branchById(user.branch_id).key, counter: user.counter, current: currentOf(user) || null,
    services: all('SELECT v.id, v.name, v.prefix FROM services v JOIN staff_services ss ON ss.service_id = v.id WHERE ss.staff_id = ? ORDER BY v.prefix', user.id),
    waiting: all(`SELECT t.code, t.created_at, v.name service, v.prefix FROM tickets t
      JOIN staff_services ss ON ss.service_id = t.service_id AND ss.staff_id = ? JOIN services v ON v.id = t.service_id
      WHERE t.day = ? AND t.status = 'waiting' ORDER BY t.id`, user.id, today()),
  })],
  ['POST', /^\/api\/next$/, 'staff', ({ user }) => { const t = callNext(user); announce(user, t); return t; }],
  ['POST', /^\/api\/recall$/, 'staff', ({ user }) => {
    const t = currentOf(user);
    if (!t) throw new Fail(409, 'لا يوجد رقم حالي لإعادة ندائه');
    announce(user, t);
    return t;
  }],
  ['POST', /^\/api\/(done|noshow)$/, 'staff', ({ user, m }) => {
    if (!endCurrent(user, m[1])) throw new Fail(409, 'لا يوجد رقم حالي');
    changed(user.branch_id);
    return {};
  }],

  ['GET', /^\/api\/admin$/, 'admin', ({ user }) => adminData(user)],
  ['POST', /^\/api\/admin\/branches$/, 'admin', ({ body, user }) => ({ id: newBranch(user.company_id, text(body.name, 'اسم الفرع')) })],
  ['PUT', /^\/api\/admin\/branches\/(\d+)$/, 'admin', ({ body, user, m }) => {
    const b = ownBranch(user, m[1]), active = body.active === false ? 0 : 1;
    if (!active && busy('branch_id', b.id)) throw new Fail(409, 'لا يمكن إيقاف الفرع وفيه عملاء الآن. أنهِ الدور أولاً');
    run('UPDATE branches SET name = ?, print = ?, active = ? WHERE id = ?', text(body.name, 'اسم الفرع'), body.print ? 1 : 0, active, b.id);
    changed(b.id);
    return {};
  }],
  ['POST', /^\/api\/admin\/staff$/, 'admin', ({ body, user }) => { saveStaff(user, null, body); return {}; }],
  ['PUT', /^\/api\/admin\/staff\/(\d+)$/, 'admin', ({ body, user, m }) => { saveStaff(user, ownStaff(user, m[1]), body); return {}; }],
  ['POST', /^\/api\/admin\/services$/, 'admin', ({ body, user }) => {
    const b = ownBranch(user, body.branch_id), name = text(body.name, 'اسم الخدمة'), prefix = prefixOf(body.prefix);
    unique(() => run('INSERT INTO services (branch_id, name, prefix) VALUES (?, ?, ?)', b.id, name, prefix), 'هذا الرمز مستخدم لخدمة أخرى');
    changed(b.id);
    return {};
  }],
  ['PUT', /^\/api\/admin\/services\/(\d+)$/, 'admin', ({ body, user, m }) => {
    const v = one('SELECT v.* FROM services v JOIN branches b ON b.id = v.branch_id WHERE v.id = ? AND b.company_id = ?', Number(m[1]), user.company_id);
    if (!v) throw new Fail(404, 'الخدمة غير موجودة');
    const name = text(body.name, 'اسم الخدمة'), prefix = prefixOf(body.prefix), active = body.active === false ? 0 : 1;
    if (!active && busy('service_id', v.id)) throw new Fail(409, 'لا يمكن إيقاف الخدمة وفيها عملاء الآن. أنهِ الدور أولاً');
    unique(() => run('UPDATE services SET name = ?, prefix = ?, active = ? WHERE id = ?', name, prefix, active, v.id), 'هذا الرمز مستخدم لخدمة أخرى');
    changed(v.branch_id);
    return {};
  }],

  ['GET', /^\/api\/owner$/, 'owner', () => ({ ...ownerData(), methods: METHODS })],
  ['POST', /^\/api\/owner\/companies$/, 'owner', ({ body }) => {
    const name = text(body.name, 'اسم الشركة'), branch = text(body.branch, 'اسم الفرع الأول');
    const price = amount(body.price, 'الاشتراك الشهري', 0), trial = integer(body.trial, 'أيام التجربة', 0, 365);
    const admin = text(body.admin_name, 'اسم المدير'), login = username(body.username), pass = hash(password(body.password));
    return unique(() => tx(() => {
      const id = Number(run('INSERT INTO companies (name, phone, price, paid_until, created_at) VALUES (?, ?, ?, ?, ?)',
        name, optional(body.phone, 30), price, addDays(today(), trial - 1), Date.now()).lastInsertRowid);
      run("INSERT INTO staff (company_id, name, username, pass, role) VALUES (?, ?, ?, ?, 'admin')", id, admin, login, pass);
      newBranch(id, branch);
      return { id };
    }), TAKEN);
  }],
  ['PUT', /^\/api\/owner\/companies\/(\d+)$/, 'owner', ({ body, m }) => {
    const c = companyFor(m[1]);
    const name = text(body.name, 'اسم الشركة'), price = amount(body.price, 'الاشتراك الشهري', 0);
    const admin = text(body.admin_name, 'اسم المدير'), login = username(body.username), pass = body.password ? hash(password(body.password)) : null;
    unique(() => tx(() => {
      run('UPDATE companies SET name = ?, phone = ?, price = ?, active = ? WHERE id = ?', name, optional(body.phone, 30), price, body.active === false ? 0 : 1, c.id);
      const { id } = one("SELECT id FROM staff WHERE company_id = ? AND role = 'admin'", c.id);
      run('UPDATE staff SET name = ?, username = ? WHERE id = ?', admin, login, id);
      if (pass) {
        run('UPDATE staff SET pass = ? WHERE id = ?', pass, id);
        run('DELETE FROM sessions WHERE staff_id = ?', id);
      }
    }), TAKEN);
    companyChanged(c.id);
    return {};
  }],
  ['POST', /^\/api\/owner\/companies\/(\d+)\/payments$/, 'owner', ({ body, m }) => {
    const paid = amount(body.amount, 'المبلغ', 1), months = integer(body.months, 'عدد الشهور', 1, 36);
    if (!METHODS.includes(body.method)) throw new Fail(400, 'اختر طريقة الدفع');
    const until = tx(() => {
      const c = companyFor(m[1]);
      const from = c.paid_until >= today() ? addDays(c.paid_until, 1) : today();
      const to = addDays(addMonths(from, months), -1);
      run(`INSERT INTO payments (company_id, amount, months, method, note, from_day, to_day, prev_until, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, c.id, paid, months, body.method, optional(body.note), from, to, c.paid_until, Date.now());
      run('UPDATE companies SET paid_until = ? WHERE id = ?', to, c.id);
      return to;
    });
    companyChanged(Number(m[1]));
    return { paid_until: until };
  }],
  ['POST', /^\/api\/owner\/payments\/(\d+)\/void$/, 'owner', ({ m }) => {
    const p = tx(() => {
      const row = one('SELECT * FROM payments WHERE id = ? AND voided = 0', Number(m[1]));
      if (!row) throw new Fail(404, 'الدفعة غير موجودة أو ملغاة');
      if (one('SELECT 1 FROM payments WHERE company_id = ? AND voided = 0 AND id > ?', row.company_id, row.id)) throw new Fail(409, 'ألغِ آخر دفعة للشركة أولاً');
      run('UPDATE payments SET voided = 1 WHERE id = ?', row.id);
      run('UPDATE companies SET paid_until = ? WHERE id = ?', row.prev_until, row.company_id);
      return row;
    });
    companyChanged(p.company_id);
    return {};
  }],
  ['PUT', /^\/api\/owner\/settings$/, 'owner', ({ body }) => {
    const currency = text(body.currency, 'العملة', 10), grace = integer(body.grace, 'أيام السماح', 0, 60);
    run("UPDATE settings SET value = ? WHERE key = 'currency'", currency);
    run("UPDATE settings SET value = ? WHERE key = 'grace'", String(grace));
    for (const c of all('SELECT id FROM companies')) companyChanged(c.id);
    return {};
  }],
];

const sessionUser = (sid) => sid && one(`SELECT s.* FROM sessions x JOIN staff s ON s.id = x.staff_id
  WHERE x.token = ? AND x.expires > ? AND s.active = 1`, sha(sid), Date.now());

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

const PAGES = { '/': 'index.html', '/kiosk': 'kiosk.html', '/display': 'display.html', '/staff': 'staff.html', '/admin': 'admin.html', '/owner': 'owner.html' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' };
const files = new Map(Object.entries(PAGES));
for (const f of fs.readdirSync(path.join(ROOT, 'public'), { recursive: true }))
  if (/\.(css|js|woff2)$/.test(f)) files.set('/' + f.split(path.sep).join('/'), f);

const server = http.createServer(async (req, res) => {
  const [url, query] = req.url.split('?');
  const sid = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (url === '/api/events' && req.method === 'GET') {
      const key = new URLSearchParams(query).get('b');
      const branch = key && branchByKey(key), user = !key && sessionUser(sid);
      if (!key && user?.role !== 'admin') throw new Fail(401, 'سجّل الدخول أولاً');
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n');
      send(res, 'state', key ? branchState(branch) : {});
      clients.set(res, key ? { branch: branch?.id } : { company: user.company_id });
      res.on('close', () => clients.delete(res));
      return;
    }
    if (url.startsWith('/api/')) {
      for (const [method, re, role, fn] of routes) {
        const m = method === req.method && re.exec(url);
        if (!m) continue;
        const user = role && sessionUser(sid);
        if (role && !user) throw new Fail(401, 'سجّل الدخول أولاً');
        if (role && role !== 'any' && user.role !== role) throw new Fail(403, 'هذا الحساب ليس له صلاحية لهذه الصفحة');
        if (role === 'staff' && !branchOpen(branchById(user.branch_id))) throw new Fail(402, 'الفرع أو اشتراك الشركة متوقف. راجع مدير الشركة');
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
