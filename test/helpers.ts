import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { expect } from 'vitest';
import { buildApp } from '../src/server/app.ts';
import type { AdminData, OwnerData } from '../src/shared/types.ts';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/queue_test';

/** Starts servers on an empty database. Refuses any database whose name does not end in _test. */
export async function start(servers = 1) {
  if (!new URL(url).pathname.endsWith('_test')) throw new Error('TEST_DATABASE_URL must name a database ending in _test');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await c.end();
  // Started together on purpose: migrations and the first account must be created only once.
  return Promise.all(Array.from({ length: servers }, () => buildApp({ databaseUrl: url, ownerPassword: 'owner-pass', timezone: 'Asia/Kuwait' })));
}

export type Client = ReturnType<typeof client>;
export function client(app: FastifyInstance) {
  let cookie = '';
  return async (method: 'GET' | 'POST' | 'PUT', path: string, body?: object) => {
    const r = await app.inject({ method, url: path, headers: { cookie }, ...(body && { payload: body }) });
    const set = r.headers['set-cookie'];
    if (set) cookie = String(set).split(';')[0]!;
    return { status: r.statusCode, body: r.json() };
  };
}
export async function login(app: FastifyInstance, username: string, password: string) {
  const c = client(app);
  expect((await c('POST', '/api/login', { username, password })).status).toBe(200);
  return c;
}
export const ownerData = async (c: Client) => (await c('GET', '/api/owner')).body as OwnerData;
export const adminData = async (c: Client) => (await c('GET', '/api/admin')).body as AdminData;

/** A company with one branch and services A, B and C. */
export async function company(app: FastifyInstance, owner: Client, name: string, extra = {}) {
  const r = await owner('POST', '/api/owner/companies', { name, branch: 'الرئيسي', price: '12.5', trial: 14, adminName: 'مدير', username: 'boss-' + name, password: 'boss-pass', timezone: 'Asia/Kuwait', ...extra });
  expect(r.status, r.body.error).toBe(200);
  const admin = await login(app, 'boss-' + name, 'boss-pass');
  const { id, key } = (await adminData(admin)).branches[0]!;
  for (const p of ['A', 'B', 'C']) expect((await admin('POST', '/api/admin/services', { branchId: id, name: 'خدمة ' + p, prefix: p })).status).toBe(200);
  const [a, b, c] = (await adminData(admin)).branches[0]!.services.map((s) => s.id) as [number, number, number];
  const hire = async (username: string, counter: string, services: number[]) => {
    const body = { name: 'موظف ' + username, username, password: 'secret-1', counter, branchId: id, services };
    expect((await admin('POST', '/api/admin/staff', body)).status).toBe(200);
    return { body, desk: await login(app, username, 'secret-1'), id: (await adminData(admin)).staff.find((s) => s.username === username)!.id };
  };
  const take = async (service: number) => client(app)('POST', '/api/tickets', { branch: key, serviceId: service });
  return { id: r.body.id as number, admin, branch: id, key, a, b, c, hire, take };
}
