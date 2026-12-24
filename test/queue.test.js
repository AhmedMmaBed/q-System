import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let proc, base, owner;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-'));
before(async () => {
  proc = spawn(process.execPath, ['server.js'], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, PORT: '0', DATA_DIR: dir, OWNER_PASSWORD: 'owner-pass' } });
  base = await new Promise((r) => { let s = ''; proc.stdout.on('data', (d) => { s += d; const m = /http:\S+/.exec(s); if (m) r(m[0]); }); });
  owner = await login('owner', 'owner-pass');
});
after(() => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const client = () => {
  let cookie = '';
  return async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body && JSON.stringify(body) });
    const c = r.headers.get('set-cookie'); if (c) cookie = c.split(';')[0];
    return { status: r.status, ...(await r.json()) };
  };
};
const login = async (username, password) => { const c = client(); assert.equal((await c('POST', '/api/login', { username, password })).status, 200); return c; };

const company = async (owner, n, extra = {}) => {
  const r = await owner('POST', '/api/owner/companies', { name: 'شركة ' + n, branch: 'الرئيسي', price: '12.5', trial: 14, admin_name: 'مدير', username: 'boss' + n, password: 'boss-pass', ...extra });
  assert.equal(r.status, 200, r.error);
  const admin = await login('boss' + n, 'boss-pass');
  const b = (await admin('GET', '/api/admin')).branches[0];
  for (const p of ['A', 'B', 'C']) assert.equal((await admin('POST', '/api/admin/services', { branch_id: b.id, name: 'خدمة ' + p, prefix: p })).status, 200);
  const sv = (await admin('GET', '/api/admin')).branches[0].services.map((v) => v.id);
  return { id: r.id, admin, b, sv };
};

test('full day at the counter', async () => {
  const pub = client();
  assert.equal((await pub('GET', '/api/admin')).status, 401);
  assert.equal((await pub('POST', '/api/next', {})).status, 401);
  assert.equal((await pub('POST', '/api/login', { username: 'owner', password: 'no' })).status, 401);
  const { admin, b, sv } = await company(owner, 1);
  const person = (n, services) => ({ name: 'موظف ' + n, username: 'u' + n, password: 'secret' + n, counter: String(n), branch_id: b.id, services: services.map((i) => sv[i - 1]) });
  assert.equal((await admin('POST', '/api/admin/staff', person(1, [1]))).status, 200);
  assert.equal((await admin('POST', '/api/admin/staff', person(2, [1, 2]))).status, 200);
  assert.equal((await admin('POST', '/api/admin/staff', person(2, [1]))).status, 409);
  assert.equal((await admin('POST', '/api/admin/staff', person(3, []))).status, 400);

  const codes = [];
  for (const s of [1, 1, 2, 1]) codes.push((await pub('POST', '/api/tickets', { branch: b.key, service_id: sv[s - 1] })).code);
  assert.deepEqual(codes, ['A001', 'A002', 'B001', 'A003']);
  assert.equal((await pub('POST', '/api/tickets', { branch: b.key, service_id: 999 })).status, 404);

  const one = await login('u1', 'secret1'), two = await login('u2', 'secret2');
  assert.equal((await one('GET', '/api/admin')).status, 403);
  const called = await Promise.all([one('POST', '/api/next', {}), two('POST', '/api/next', {})]);
  assert.deepEqual(called.map((t) => t.code).sort(), ['A001', 'A002']);
  assert.equal((await one('POST', '/api/next', {})).code, 'A003'); // u1 does not handle B
  assert.equal((await one('POST', '/api/next', {})).status, 409);
  assert.equal((await one('GET', '/api/me')).current.code, 'A003'); // an empty queue keeps the current customer
  assert.equal((await two('POST', '/api/recall', {})).status, 200);
  assert.equal((await two('POST', '/api/noshow', {})).status, 200);
  assert.equal((await two('POST', '/api/noshow', {})).status, 409);

  // stopping an employee signs them out and returns their customer to the queue
  const id = (await admin('GET', '/api/admin')).staff.find((s) => s.username === 'u1').id;
  assert.equal((await admin('PUT', '/api/admin/staff/' + id, { ...person(1, [1]), password: '', active: false })).status, 200);
  assert.equal((await one('GET', '/api/me')).status, 401);
  assert.equal((await admin('PUT', '/api/admin/services/' + sv[0], { name: 'x', prefix: 'A', active: false })).status, 409);
  assert.equal((await two('POST', '/api/next', {})).code, 'B001');
  assert.equal((await two('POST', '/api/next', {})).code, 'A003');

  // moving an employee to another service takes effect immediately
  const id2 = (await admin('GET', '/api/admin')).staff.find((s) => s.username === 'u2').id;
  await admin('PUT', '/api/admin/staff/' + id2, { ...person(2, [3]), password: '' });
  assert.deepEqual((await two('GET', '/api/me')).services.map((s) => s.prefix), ['C']);
});

test('companies and branches are isolated', async () => {
  const x = await company(owner, 'x'), y = await company(owner, 'y');
  const pub = client();
  // same codes in two companies and in two branches of one company
  const b2 = (await x.admin('POST', '/api/admin/branches', { name: 'الثاني' })).id;
  await x.admin('POST', '/api/admin/services', { branch_id: b2, name: 'خدمة', prefix: 'A' });
  const second = (await x.admin('GET', '/api/admin')).branches.find((b) => b.id === b2);
  const take = (b, s) => pub('POST', '/api/tickets', { branch: b.key, service_id: s });
  assert.equal((await take(x.b, x.sv[0])).code, 'A001');
  assert.equal((await take(second, second.services[0].id)).code, 'A001');
  assert.equal((await take(y.b, y.sv[0])).code, 'A001');
  assert.equal((await take(y.b, x.sv[0])).status, 404); // a service of another branch
  assert.equal((await take({ key: 'nope' }, x.sv[0])).status, 404);

  const person = { name: 'س', username: 'xs', password: 'secret', counter: '1', branch_id: x.b.id, services: [x.sv[0]] };
  assert.equal((await x.admin('POST', '/api/admin/staff', person)).status, 200);
  const staff = (await x.admin('GET', '/api/admin')).staff[0];
  // company y reaches nothing of company x
  assert.equal((await y.admin('GET', '/api/admin')).staff.length, 0);
  assert.equal((await y.admin('PUT', '/api/admin/staff/' + staff.id, { ...person, branch_id: y.b.id, services: [y.sv[0]] })).status, 404);
  assert.equal((await y.admin('POST', '/api/admin/staff', { ...person, username: 'ys' })).status, 404);
  assert.equal((await y.admin('POST', '/api/admin/staff', { ...person, username: 'ys', branch_id: y.b.id })).status, 400);
  assert.equal((await y.admin('PUT', '/api/admin/branches/' + x.b.id, { name: 'z' })).status, 404);
  assert.equal((await y.admin('PUT', '/api/admin/services/' + x.sv[0], { name: 'z', prefix: 'Z' })).status, 404);
  assert.equal((await y.admin('POST', '/api/admin/services', { branch_id: x.b.id, name: 'z', prefix: 'Z' })).status, 404);
  assert.equal((await y.admin('GET', '/api/owner')).status, 403);
  assert.equal((await owner('GET', '/api/admin')).status, 403);

  // moving someone mid-service returns their customer to the old branch's queue
  const s = await login('xs', 'secret');
  assert.equal((await s('POST', '/api/next', {})).code, 'A001');
  assert.equal((await x.admin('PUT', '/api/admin/staff/' + staff.id, { ...person, password: '', branch_id: b2, services: [second.services[0].id] })).status, 200);
  const after = await x.admin('GET', '/api/admin');
  assert.equal(after.branches.find((b) => b.id === x.b.id).today.waiting, 1);
  assert.equal((await s('GET', '/api/me')).branch, 'الثاني');
  assert.equal((await s('POST', '/api/next', {})).status, 200);
});

test('subscription: expiry stops the screens, payment reopens them, void undoes it', async () => {
  await owner('PUT', '/api/owner/settings', { currency: 'د.ك', grace: 0 });
  const c = await company(owner, 'pay', { trial: 0 });
  await c.admin('POST', '/api/admin/staff', { name: 'س', username: 'ps', password: 'secret', counter: '1', branch_id: c.b.id, services: [c.sv[0]] });
  const pub = client(), s = await login('ps', 'secret');
  const take = () => pub('POST', '/api/tickets', { branch: c.b.key, service_id: c.sv[0] });
  const info = async () => (await owner('GET', '/api/owner')).companies.find((x) => x.id === c.id);
  assert.equal((await info()).status, 'expired');
  assert.equal((await take()).status, 402);
  assert.equal((await s('GET', '/api/me')).status, 402);
  assert.equal((await c.admin('GET', '/api/admin')).status, 200); // the admin can still see the bill
  await owner('PUT', '/api/owner/settings', { currency: 'د.ك', grace: 3 });
  assert.equal((await info()).status, 'grace');
  assert.equal((await take()).status, 200);
  await owner('PUT', '/api/owner/settings', { currency: 'د.ك', grace: 0 });

  const pay = (b) => owner('POST', `/api/owner/companies/${c.id}/payments`, { amount: '12.500', months: 1, method: 'كاش', ...b });
  for (const bad of [{ amount: 0 }, { amount: '' }, { months: 1.5 }, { months: 0 }, { method: 'x' }]) assert.equal((await pay(bad)).status, 400);
  assert.equal((await c.admin('POST', `/api/owner/companies/${c.id}/payments`, { amount: 1, months: 1, method: 'كاش' })).status, 403);
  const first = (await pay({})).paid_until, next = (await pay({ months: 2 })).paid_until;
  assert.ok(next > first);
  assert.equal((await take()).status, 200);
  const mine = (await owner('GET', '/api/owner')).payments.filter((p) => p.company_id === c.id);
  assert.equal(mine[0].amount, 12500);
  assert.equal((await owner('POST', `/api/owner/payments/${mine[1].id}/void`, {})).status, 409);
  assert.equal((await owner('POST', `/api/owner/payments/${mine[0].id}/void`, {})).status, 200);
  assert.equal((await info()).paid_until, first);
  assert.equal((await owner('POST', `/api/owner/payments/${mine[1].id}/void`, {})).status, 200);
  assert.equal((await info()).status, 'expired');
});
