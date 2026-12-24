import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let proc, base;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-'));
before(async () => {
  proc = spawn(process.execPath, ['server.js'], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, PORT: '0', DATA_DIR: dir, ADMIN_PASSWORD: 'admin-pass' } });
  base = await new Promise((r) => { let s = ''; proc.stdout.on('data', (d) => { s += d; const m = /http:\S+/.exec(s); if (m) r(m[0]); }); });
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

test('full day at the counter', async () => {
  const pub = client();
  assert.equal((await pub('GET', '/api/admin')).status, 401);
  assert.equal((await pub('POST', '/api/next', {})).status, 401);
  assert.equal((await pub('POST', '/api/login', { username: 'admin', password: 'no' })).status, 401);
  const admin = await login('admin', 'admin-pass');
  const person = (n, services) => ({ name: 'موظف ' + n, username: 'u' + n, password: 'secret' + n, counter: String(n), services });
  assert.equal((await admin('POST', '/api/admin/staff', person(1, [1]))).status, 200);
  assert.equal((await admin('POST', '/api/admin/staff', person(2, [1, 2]))).status, 200);
  assert.equal((await admin('POST', '/api/admin/staff', person(2, [1]))).status, 409);
  assert.equal((await admin('POST', '/api/admin/staff', person(3, []))).status, 400);

  const codes = [];
  for (const s of [1, 1, 2, 1]) codes.push((await pub('POST', '/api/tickets', { service_id: s })).code);
  assert.deepEqual(codes, ['A001', 'A002', 'B001', 'A003']);
  assert.equal((await pub('POST', '/api/tickets', { service_id: 99 })).status, 404);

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
  assert.equal((await admin('PUT', '/api/admin/services/1', { name: 'x', prefix: 'A', active: false })).status, 409);
  assert.equal((await two('POST', '/api/next', {})).code, 'B001');
  assert.equal((await two('POST', '/api/next', {})).code, 'A003');

  // moving an employee to another service takes effect immediately
  const id2 = (await admin('GET', '/api/admin')).staff.find((s) => s.username === 'u2').id;
  await admin('PUT', '/api/admin/staff/' + id2, { ...person(2, [3]), password: '' });
  assert.deepEqual((await two('GET', '/api/me')).services.map((s) => s.prefix), ['C']);
});
