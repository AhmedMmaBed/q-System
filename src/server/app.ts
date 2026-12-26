import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { eq, sql } from 'drizzle-orm';
import Fastify from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { authRoutes, hashPassword, purgeExpired } from './auth.ts';
import { brandingRoutes } from './branding.ts';
import { companyRoutes } from './company.ts';
import { connect, prepare } from './db.ts';
import { Fail } from './errors.ts';
import { Live } from './live.ts';
import { ownerRoutes } from './owner.ts';
import { queueRoutes } from './queue.ts';
import { settings, users } from './schema.ts';

export type Config = {
  databaseUrl: string; ownerPassword?: string; timezone: string; poolSize?: number;
  /** How many reverse proxies sit in front, so client addresses and HTTPS are read correctly. */
  trustProxy?: number; log?: boolean;
};

export async function buildApp(config: Config) {
  await prepare(config.databaseUrl, async (db) => {
    await db.insert(settings).values({}).onConflictDoNothing();
    if ((await db.select({ id: users.id }).from(users).where(eq(users.role, 'owner')).limit(1)).length) return;
    const password = config.ownerPassword || crypto.randomBytes(12).toString('base64url');
    await db.insert(users).values({ role: 'owner', name: 'الإدارة الرئيسية', username: 'owner', passwordHash: await hashPassword(password) });
    if (!config.ownerPassword) console.log(`Owner account created: owner / ${password}  (shown once, change it after signing in)`);
  });

  const { pool, db } = connect(config.databaseUrl, config.poolSize);
  const live = new Live(db, config.databaseUrl);
  const hops = config.trustProxy ?? 0;
  const app = Fastify({ logger: config.log ? { level: 'warn' } : false, trustProxy: (_address, hop) => hop < hops, bodyLimit: 20_000, forceCloseConnections: true });
  await app.register(cookie);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'SAMEORIGIN').header('Referrer-Policy', 'same-origin');
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });
  app.setErrorHandler((e: Error & { statusCode?: number }, req, reply) => {
    if (e instanceof Fail) return reply.code(e.status).send({ error: e.message });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'طلب غير صحيح' });
    console.error(req.method, req.url, e);
    return reply.code(500).send({ error: 'حدث خطأ في السيرفر. حاول مرة أخرى' });
  });

  app.get('/api/health', async () => { await db.execute(sql`SELECT 1`); return { ok: true }; });
  authRoutes(app, db);
  queueRoutes(app, db);
  companyRoutes(app, db);
  brandingRoutes(app, db);
  ownerRoutes(app, db, config.timezone);
  live.routes(app);

  const dist = path.join(import.meta.dirname, '../../dist');
  if (fs.existsSync(dist)) {
    await app.register(fastifyStatic, { root: path.join(dist, 'assets'), prefix: '/assets/', immutable: true, maxAge: '1y' });
    for (const page of ['/', '/owner', '/admin', '/staff', '/kiosk', '/display'])
      app.get(page, (_req, reply) => reply.header('Cache-Control', 'no-cache').sendFile('index.html', dist, { maxAge: 0, immutable: false, cacheControl: false }));
  }
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'غير موجود' }));

  await live.start();
  const purge = setInterval(() => purgeExpired(db).catch((e) => console.error('Cleanup failed:', e.message)), 3600e3);
  app.addHook('preClose', () => live.close());
  app.addHook('onClose', async () => { clearInterval(purge); await pool.end(); });
  return app;
}
