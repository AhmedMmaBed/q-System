import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { adminData, client, company, login, ownerData, start, type Client } from './helpers.ts';

let app: FastifyInstance, owner: Client;
beforeAll(async () => { [app] = (await start()) as [FastifyInstance]; owner = await login(app, 'owner', 'owner-pass'); });
afterAll(() => app.close());

test('access control', async () => {
  const pub = client(app);
  for (const path of ['/api/owner', '/api/admin', '/api/desk', '/api/events']) expect((await pub('GET', path)).status).toBe(401);
  expect((await pub('POST', '/api/login', { username: 'owner', password: 'no' })).status).toBe(401);
  expect((await pub('POST', '/api/login', { username: ['x'], password: {} })).status).toBe(400);
  const c = await company(app, owner, 'access');
  expect((await c.admin('GET', '/api/owner')).status).toBe(403);
  expect((await owner('GET', '/api/admin')).status).toBe(403);
  for (let i = 0; i < 10; i++) await pub('POST', '/api/login', { username: 'nobody', password: 'x' });
  expect((await pub('POST', '/api/login', { username: 'nobody', password: 'x' })).status).toBe(429);
});

test('a day at the counter', async () => {
  const c = await company(app, owner, 'day');
  const codes = [];
  for (const s of [c.a, c.a, c.b, c.a]) codes.push((await c.take(s)).body.code);
  expect(codes).toEqual(['A001', 'A002', 'B001', 'A003']);
  const one = await c.hire('one', '1', [c.a]), two = await c.hire('two', '2', [c.a, c.b]);
  expect((await c.admin('POST', '/api/admin/staff', two.body)).status).toBe(409);
  expect((await c.admin('POST', '/api/admin/staff', { ...two.body, username: 'three', services: [] })).status).toBe(400);
  expect((await c.admin('POST', '/api/admin/staff', { ...two.body, username: 'three', password: '' })).status).toBe(400);

  expect((await one.desk('POST', '/api/desk/next')).body).toMatchObject({ code: 'A001', counter: '1' });
  expect((await two.desk('POST', '/api/desk/next')).body.code).toBe('A002');
  expect((await one.desk('POST', '/api/desk/next')).body.code).toBe('A003'); // does not handle B
  expect((await one.desk('POST', '/api/desk/next')).status).toBe(409);
  expect((await one.desk('GET', '/api/desk')).body.current.code).toBe('A003'); // an empty queue keeps the current customer
  expect((await two.desk('POST', '/api/desk/recall')).body.code).toBe('A002');
  expect((await two.desk('POST', '/api/desk/noshow')).status).toBe(200);
  expect((await two.desk('POST', '/api/desk/noshow')).status).toBe(409);

  // stopping someone signs them out and returns their customer to the queue
  expect((await c.admin('PUT', '/api/admin/staff/' + one.id, { ...one.body, password: '', active: false })).status).toBe(200);
  expect((await one.desk('GET', '/api/desk')).status).toBe(401);
  expect((await c.admin('PUT', '/api/admin/services/' + c.a, { name: 'x', prefix: 'A', active: false })).status).toBe(409);
  expect((await two.desk('POST', '/api/desk/next')).body.code).toBe('B001');
  expect((await two.desk('POST', '/api/desk/next')).body.code).toBe('A003');
  expect((await adminData(c.admin)).branches[0]!.today).toMatchObject({ total: 4, waiting: 0, done: 2, noshow: 1 });
});

test('simultaneous requests never share a number or a customer', async () => {
  const c = await company(app, owner, 'rush');
  const taken = await Promise.all(Array.from({ length: 40 }, () => c.take(c.a)));
  expect(new Set(taken.map((t) => t.body.code)).size).toBe(40);
  const desks = [];
  for (let i = 0; i < 8; i++) desks.push(await c.hire('rush' + i, String(i), [c.a]));
  const called = await Promise.all(desks.map((d) => d.desk('POST', '/api/desk/next')));
  expect(called.map((r) => r.body.code).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `A00${i + 1}`));
  // a double click calls two customers in turn and never leaves two open at once
  await Promise.all([desks[0]!.desk('POST', '/api/desk/next'), desks[0]!.desk('POST', '/api/desk/next')]);
  expect((await adminData(c.admin)).branches[0]!.services[0]!.serving).toHaveLength(8);
});

test('companies and branches are isolated', async () => {
  const x = await company(app, owner, 'x'), y = await company(app, owner, 'y');
  const second = (await x.admin('POST', '/api/admin/branches', { name: 'الثاني' })).body.id as number;
  await x.admin('POST', '/api/admin/services', { branchId: second, name: 'خدمة', prefix: 'A' });
  const b2 = (await adminData(x.admin)).branches.find((b) => b.id === second)!;
  const pub = client(app);
  expect((await x.take(x.a)).body.code).toBe('A001');
  expect((await pub('POST', '/api/tickets', { branch: b2.key, serviceId: b2.services[0]!.id })).body.code).toBe('A001');
  expect((await y.take(x.a)).status).toBe(404);
  expect((await pub('POST', '/api/tickets', { branch: 'nope', serviceId: x.a })).status).toBe(404);

  const s = await x.hire('xs', '1', [x.a]);
  const branch = { name: 'z', print: true, active: true };
  expect((await adminData(y.admin)).staff).toHaveLength(0);
  expect((await y.admin('PUT', '/api/admin/staff/' + s.id, { ...s.body, branchId: y.branch, services: [y.a] })).status).toBe(404);
  expect((await y.admin('POST', '/api/admin/staff', { ...s.body, username: 'ys' })).status).toBe(404);
  expect((await y.admin('POST', '/api/admin/staff', { ...s.body, username: 'ys', branchId: y.branch })).status).toBe(400);
  expect((await y.admin('PUT', '/api/admin/branches/' + x.branch, branch)).status).toBe(404);
  expect((await y.admin('PUT', '/api/admin/services/' + x.a, { name: 'z', prefix: 'Z' })).status).toBe(404);
  expect((await y.admin('POST', '/api/admin/services', { branchId: x.branch, name: 'z', prefix: 'Z' })).status).toBe(404);

  // moving someone mid-service returns their customer to the old branch
  await s.desk('POST', '/api/desk/next');
  expect((await x.admin('PUT', '/api/admin/staff/' + s.id, { ...s.body, password: '', branchId: second, services: [b2.services[0]!.id] })).status).toBe(200);
  expect((await adminData(x.admin)).branches.find((b) => b.id === x.branch)!.today.waiting).toBe(1);
  expect((await s.desk('GET', '/api/desk')).body.branch).toBe('الثاني');
  expect((await s.desk('POST', '/api/desk/next')).status).toBe(200);
});

test('subscriptions stop and reopen the screens', async () => {
  const c = await company(app, owner, 'pay', { trial: 0 });
  const s = await c.hire('ps', '1', [c.a]);
  const grace = (graceDays: number) => owner('PUT', '/api/owner/settings', { currency: 'د.ك', graceDays });
  const info = async () => (await ownerData(owner)).companies.find((x) => x.id === c.id)!;
  expect((await info()).status).toBe('grace');
  expect((await c.take(c.a)).status).toBe(200);
  await grace(0);
  expect((await info()).status).toBe('expired');
  expect((await c.take(c.a)).status).toBe(402);
  expect((await s.desk('GET', '/api/desk')).status).toBe(402);
  expect((await s.desk('POST', '/api/desk/next')).status).toBe(402);
  expect((await c.admin('GET', '/api/admin')).status).toBe(200); // the admin can still see the bill

  const pay = (b: object = {}) => owner('POST', `/api/owner/companies/${c.id}/payments`, { amount: '12.500', months: 1, method: 'كاش', ...b });
  for (const bad of [{ amount: 0 }, { amount: '' }, { amount: 'x' }, { months: 1.5 }, { months: 0 }, { method: 'x' }]) expect((await pay(bad)).status).toBe(400);
  const first = (await pay()).body.paidUntil;
  expect((await pay({ months: 2 })).body.paidUntil > first).toBe(true);
  expect((await c.take(c.a)).status).toBe(200);
  const d = await ownerData(owner), [last, earlier] = d.payments.filter((p) => p.company === 'pay');
  expect(last!.amount).toBe(12500);
  expect(d.collected).toBe(25000);
  const undo = (id: number) => owner('POST', `/api/owner/payments/${id}/void`);
  expect((await undo(earlier!.id)).status).toBe(409);
  expect((await undo(last!.id)).status).toBe(200);
  expect((await undo(last!.id)).status).toBe(409);
  expect((await info()).paidUntil).toBe(first);
  await undo(earlier!.id);
  expect((await info()).status).toBe('expired');
  await grace(3);
});

test('password change signs out other sessions', async () => {
  const c = await company(app, owner, 'pw');
  const other = await login(app, 'boss-pw', 'boss-pass');
  expect((await c.admin('PUT', '/api/password', { current: 'bad', password: 'new-password' })).status).toBe(400);
  expect((await c.admin('PUT', '/api/password', { current: 'boss-pass', password: 'new-password' })).status).toBe(200);
  expect((await c.admin('GET', '/api/admin')).status).toBe(200);
  expect((await other('GET', '/api/admin')).status).toBe(401);
});

test('each company brands its own screens', async () => {
  const c = await company(app, owner, 'brand'), other = await company(app, owner, 'plain');
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(50)]);
  const set = (body: object) => c.admin('PUT', '/api/admin/branding', body);
  expect((await set({ color: '#ffee88' })).status).toBe(400); // white text would be unreadable
  expect((await set({ color: 'red' })).status).toBe(400);
  expect((await set({ color: null, logo: Buffer.from('<svg onload="x"/>').toString('base64') })).status).toBe(400);
  expect((await client(app)('PUT', '/api/admin/branding', { color: null })).status).toBe(401);
  expect((await set({ color: '#5b1a6b', logo: png.toString('base64') })).status).toBe(200);
  const { logo, color } = (await adminData(c.admin)).company;
  expect(color).toBe('#5b1a6b');
  const image = await app.inject(logo!);
  expect(image.headers['content-type']).toBe('image/png');
  expect(image.rawPayload.equals(png)).toBe(true);
  expect((await app.inject('/api/logo/' + other.key)).statusCode).toBe(404);
  await set({ color: null }); // leaving the logo out keeps it
  expect((await adminData(c.admin)).company).toMatchObject({ color: null, logo });
  await set({ color: null, logo: null });
  expect((await adminData(c.admin)).company.logo).toBeNull();
  expect((await app.inject(logo!)).statusCode).toBe(404);
});
